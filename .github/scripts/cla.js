// Contributor License Agreement check, run by .github/workflows/cla.yml.
//
// On every pull request it works out who wrote the commits, compares that with
// the signatures on the cla-signatures branch, sets the "CLA" commit status and
// keeps one comment up to date that says who still has to sign. A comment with
// the sign phrase adds the commenter's signature; "recheck" runs the check
// again.

const fs = require('node:fs')

const SIGN_PHRASE = 'I have read the CLA Document and I hereby sign the CLA'
const RECHECK = 'recheck'
const BRANCH = 'cla-signatures'
const FILE = 'signatures/cla.json'
const STATUS_CONTEXT = 'CLA'
const MARKER = '<!-- audiostack-cla -->'

module.exports = async ({ github, context, core }) => {
  const { owner, repo } = context.repo
  const number = context.payload.pull_request?.number ?? context.payload.issue?.number
  const comment = context.payload.comment

  if (comment) {
    const body = comment.body.trim()
    if (body !== SIGN_PHRASE && body.toLowerCase() !== RECHECK) {
      core.info('Not a CLA comment; nothing to do.')
      return
    }
  }

  const { data: pr } = await github.rest.pulls.get({ owner, repo, pull_number: number })
  if (pr.state !== 'open') {
    core.info(`Pull request #${number} is ${pr.state}; nothing to do.`)
    return
  }

  const { authors, unlinked } = await commitAuthors(github, owner, repo, number)
  let signatures = await readSignatures(github, owner, repo)

  if (comment && comment.body.trim() === SIGN_PHRASE) {
    const signer = comment.user
    const mayContribute = signer.id === pr.user.id || authors.has(signer.id)
    if (!mayContribute) {
      core.info(`${signer.login} has no commits in this pull request; not recording a signature.`)
    } else if (signatures.list.some((s) => s.id === signer.id)) {
      core.info(`${signer.login} has already signed.`)
    } else {
      signatures = await addSignature(github, owner, repo, {
        login: signer.login,
        id: signer.id,
        cla_version: claVersion(),
        signed_at: comment.created_at,
        comment_url: comment.html_url,
        pull_request: number,
      })
      core.info(`Recorded the signature of ${signer.login}.`)
    }
    if (mayContribute) {
      await github.rest.reactions
        .createForIssueComment({ owner, repo, comment_id: comment.id, content: '+1' })
        .catch((e) => core.warning(`Could not react to the comment: ${e.message}`))
    }
  }

  const signed = new Set(signatures.list.map((s) => s.id))
  const missing = [...authors.values()].filter((u) => !signed.has(u.id))
  const ok = missing.length === 0 && unlinked.length === 0

  const runUrl = `${context.serverUrl}/${owner}/${repo}/actions/runs/${context.runId}`
  await github.rest.repos.createCommitStatus({
    owner,
    repo,
    sha: pr.head.sha,
    state: ok ? 'success' : 'failure',
    context: STATUS_CONTEXT,
    description: ok
      ? 'Everyone has signed the CLA'
      : `${missing.length + unlinked.length} author(s) still have to sign the CLA`,
    target_url: runUrl,
  })

  const body = commentBody({ ok, missing, unlinked, owner, repo, pr })
  await upsertComment(github, owner, repo, number, body, { postNew: !ok })
  core.info(ok ? 'Everyone has signed the CLA.' : `Still to sign: ${missing.map((u) => u.login).join(', ')}`)
}

// The GitHub accounts that wrote the commits in the pull request. Bots do not
// sign. A commit whose email is not linked to an account cannot be signed for,
// so it is listed separately.
async function commitAuthors(github, owner, repo, number) {
  const commits = await github.paginate(github.rest.pulls.listCommits, {
    owner,
    repo,
    pull_number: number,
    per_page: 100,
  })
  const authors = new Map()
  const unlinked = []
  for (const c of commits) {
    const user = c.author
    if (user) {
      if (user.type !== 'Bot') authors.set(user.id, { id: user.id, login: user.login })
    } else {
      const { name, email } = c.commit.author
      if (!unlinked.some((u) => u.email === email)) unlinked.push({ name, email, sha: c.sha })
    }
  }
  return { authors, unlinked }
}

async function readSignatures(github, owner, repo) {
  try {
    const { data } = await github.rest.repos.getContent({ owner, repo, path: FILE, ref: BRANCH })
    const json = JSON.parse(Buffer.from(data.content, 'base64').toString('utf8'))
    return { sha: data.sha, list: json.signatures ?? [] }
  } catch (e) {
    if (e.status === 404) return { sha: undefined, list: [] }
    throw e
  }
}

// Adds a signature, reading the file again and retrying when another run wrote
// it in the meantime.
async function addSignature(github, owner, repo, signature) {
  for (let attempt = 1; ; attempt++) {
    const current = await readSignatures(github, owner, repo)
    if (current.list.some((s) => s.id === signature.id)) return current
    const list = [...current.list, signature]
    const content = JSON.stringify({ signatures: list }, null, 2) + '\n'
    const message = `Add the CLA signature of ${signature.login}`
    try {
      if (current.sha) {
        await github.rest.repos.createOrUpdateFileContents({
          owner,
          repo,
          branch: BRANCH,
          path: FILE,
          sha: current.sha,
          message,
          content: Buffer.from(content).toString('base64'),
        })
      } else {
        await createBranch(github, owner, repo, content, message)
      }
      return { list }
    } catch (e) {
      // 409: the file changed since we read it. 422: the branch was just created.
      if ((e.status === 409 || e.status === 422) && attempt < 5) continue
      throw e
    }
  }
}

// Creates cla-signatures as a branch of its own, with no history shared with
// main, holding only the signatures file.
async function createBranch(github, owner, repo, content, message) {
  const { data: tree } = await github.rest.git.createTree({
    owner,
    repo,
    tree: [{ path: FILE, mode: '100644', type: 'blob', content }],
  })
  const { data: commit } = await github.rest.git.createCommit({ owner, repo, message, tree: tree.sha, parents: [] })
  await github.rest.git.createRef({ owner, repo, ref: `refs/heads/${BRANCH}`, sha: commit.sha })
}

// The version line at the top of CLA.md, as checked out from the default branch.
function claVersion() {
  try {
    return fs.readFileSync('CLA.md', 'utf8').match(/^Version (\S+)/m)?.[1] ?? 'unknown'
  } catch {
    return 'unknown'
  }
}

function commentBody({ ok, missing, unlinked, owner, repo, pr }) {
  if (ok) return `${MARKER}\nEveryone who wrote a commit in this pull request has signed the Contributor License Agreement. Thank you!`

  const claUrl = `https://github.com/${owner}/${repo}/blob/${pr.base.repo.default_branch}/CLA.md`
  const lines = [
    MARKER,
    `Thank you for your pull request. Before we can merge it, everyone who wrote a commit in it signs our [Contributor License Agreement](${claUrl}) once. You keep the copyright in your work.`,
    '',
    'To sign, post this comment on this pull request:',
    '',
    '```',
    SIGN_PHRASE,
    '```',
  ]
  if (missing.length) {
    lines.push('', `Still to sign: ${missing.map((u) => `@${u.login}`).join(', ')}`)
  }
  if (unlinked.length) {
    lines.push(
      '',
      'These commits have an email address that is not linked to a GitHub account, so nobody can sign for them. Add the address to your GitHub account, or change the author of the commits, and push again:',
      '',
      ...unlinked.map((u) => `- ${u.sha.slice(0, 7)} by ${u.name} <${u.email}>`),
    )
  }
  lines.push('', `If this check does not update after you sign, comment \`${RECHECK}\`.`)
  return lines.join('\n')
}

// Keeps a single CLA comment on the pull request. When everyone has signed and
// there is no comment yet, it posts none.
async function upsertComment(github, owner, repo, number, body, { postNew }) {
  const comments = await github.paginate(github.rest.issues.listComments, {
    owner,
    repo,
    issue_number: number,
    per_page: 100,
  })
  const existing = comments.find((c) => c.user?.type === 'Bot' && c.body?.includes(MARKER))
  if (existing) {
    if (existing.body !== body) {
      await github.rest.issues.updateComment({ owner, repo, comment_id: existing.id, body })
    }
  } else if (postNew) {
    await github.rest.issues.createComment({ owner, repo, issue_number: number, body })
  }
}
