# AudioStack station library for Liquidsoap 2.4.
#
# A generated station script defines the constants below and then includes this
# file. One Liquidsoap process runs one station.
#
#   STATION_ID, STATION_NAME, STATION_DESCRIPTION, STATION_GENRE, STATION_URL
#   HTTP_PORT        local control port (bound to 127.0.0.1)
#   RUNTIME_PATH     JSON file with settings that may change without a restart
#   FALLBACK_PATH    emergency audio file, "" when none is configured
#   ICECAST_HOST, ICECAST_PORT, ICECAST_PASSWORD
#
# Stations with an audio logger also call output_logger (see there).
#
# The SRT input chain (buffer trimming and the clock-drift controller) is
# adapted from oszuidwest/zwfm-liquidsoap, MIT licensed,
# (c) Omroepstichting ZuidWest & Stichting BredaNu.

settings.frame.audio.samplerate := 48000
settings.frame.audio.channels := 2
settings.harbor.bind_addrs := ["127.0.0.1"]
settings.log.stdout := true
settings.log.file := false
settings.log.level := 3
settings.init.allow_root := true

# Keep quick tasks away from blocking network and disk writers.
settings.scheduler.fast_queues := 1
settings.scheduler.generic_queues := 6

let started_at = time()

# ---------------------------------------------------------------------------
# Runtime settings: changed live through POST /runtime, never need a restart.
# ---------------------------------------------------------------------------

let runtime_defaults =
  {
    silence_enabled = true,
    threshold_db = -45.0,
    max_silence = 15.0,
    min_audio = 5.0,
    forced = "",
    logger = null
  }

def read_runtime() =
  try
    let json.parse (
      parsed
    :
      {
        silence_enabled: bool,
        threshold_db: float,
        max_silence: float,
        min_audio: float,
        forced: string,
        logger: bool?
      }
    ) = file.contents(RUNTIME_PATH)
    parsed
  catch err do
    log.important(
      label="runtime",
      "Using default runtime settings: #{err.kind}: #{err.message}"
    )
    runtime_defaults
  end
end

let initial_runtime = read_runtime()
let silence_enabled = ref(initial_runtime.silence_enabled)
let silence_threshold = ref(initial_runtime.threshold_db)
let silence_max = ref(initial_runtime.max_silence)
let silence_min_audio = ref(initial_runtime.min_audio)

# "" selects automatic fallback, otherwise a source name.
let forced_source = ref(initial_runtime.forced)

# Whether the audio logger should record. Has no effect without output_logger.
let logger_wanted = ref(initial_runtime.logger ?? false)

# ---------------------------------------------------------------------------
# Levels
# ---------------------------------------------------------------------------

let level_window_seconds = 0.3
let level_floor_dbfs = -100.0

# Clamp digital silence so the status JSON stays finite.
def level_dbfs(amplitude) =
  float.truncate(
    digits=1,
    max(level_floor_dbfs, min(0.0, dB_of_lin(amplitude)))
  )
end

def stereo_dbfs(active, levels) =
  let (left, right) = levels
  if
    active
  then
    {left = level_dbfs(left), right = level_dbfs(right), active = true}
  else
    {left = level_floor_dbfs, right = level_floor_dbfs, active = false}
  end
end

# ---------------------------------------------------------------------------
# SRT inputs
# ---------------------------------------------------------------------------

# GET /status providers, one per input.
let input_status_providers = ref([])

let input_buffer_seconds = 1.0

# FFmpeg's default MPEG-TS probe queues seconds of live audio after every
# (re)connect. A short probe keeps the delay close to the buffer target.
let srt_content_type =
  "application/ffmpeg;format=mpegts,probesize=50000,analyzeduration=200000"

# PI controller on the buffer fill level. input.srt runs on the sender's clock
# and buffer() does not absorb drift against ours, so playback is resampled by
# at most 500 ppm (well under one cent of pitch).
def drift_controller(~target) =
  let tau = 100.0
  let dt = settings.frame.duration()
  let bound = 0.0005
  let filtered = ref(target)
  let integral = ref(0.0)
  let correction = ref(0.0)

  def update(level) =
    filtered := filtered() + (level - filtered()) * dt * 10.0 / tau
    let deviation = filtered() - target
    let wanted = 2.0 * deviation / tau + integral() / (tau * tau)

    # Integrate only while unclamped, so a long excursion does not overshoot.
    if abs(wanted) < bound then integral := integral() + deviation * dt end
    correction := max(-bound, min(bound, wanted))
  end

  # After a reconnect the fill level starts from scratch.
  def reset() =
    filtered := target
    integral := 0.0
    correction := 0.0
  end

  def ratio() =
    let stretch_ratio = 1.0 - correction()

    # stretch bypasses its resampler at exactly 1.0, which clicks when
    # resampling resumes.
    if stretch_ratio == 1.0 then 1.0 + 1e-12 else stretch_ratio end
  end

  {
    update = update,
    reset = reset,
    ratio = ratio,
    correction_ppm = {correction() * 1000000.0}
  }
end

# Statistics failures keep the connection and null only its metrics.
def srt_connection(~input_id, peer, read_stats) =
  let unavailable =
    {
      peer = peer,
      latency_ms = null,
      receive_buffer_ms = null,
      rtt_ms = null,
      dropped_packets = null
    }
  try
    let stats = read_stats()
    {
      ...unavailable,
      latency_ms = stats.msRcvTsbPdDelay,
      receive_buffer_ms = stats.msRcvBuf,
      rtt_ms = stats.msRTT,
      dropped_packets = stats.pktRcvDropTotal
    }
  catch err do
    log(
      label="status",
      level=4,
      "No SRT statistics for #{input_id}: #{error.message(err)}"
    )
    unavailable
  end
end

# Returns a fallible, buffered source that is ready only while the studio is
# connected and (when silence detection is on) actually sending audio.
def create_input(~input_id, ~port, ~passphrase) =
  let studio =
    input.srt(
      id="srt_#{input_id}",
      port=port,
      enforced_encryption=true,
      passphrase=passphrase,
      content_type=srt_content_type
    )

  # Pass-through meters.
  let rms_meter =
    rms.stereo(id="rms_#{input_id}", duration=level_window_seconds, studio)
  let peak_meter =
    peak.stereo(id="peak_#{input_id}", duration=level_window_seconds, rms_meter)

  # Detect silence for status and logging.
  let detected =
    blank.detect(
      id="detect_#{input_id}",
      max_blank={silence_max()},
      min_noise={silence_min_audio()},
      threshold={silence_threshold()},
      peak_meter
    )
  detected.on_blank(
    synchronous=true,
    fun () -> log.important(label="input", "#{input_id} silence detected")
  )
  detected.on_noise(
    synchronous=true,
    fun () -> log.important(label="input", "#{input_id} audio resumed")
  )

  # Strip silence so the fallback chain can advance.
  let stripped =
    blank.strip(
      id="strip_#{input_id}",
      max_blank={silence_max()},
      min_noise={silence_min_audio()},
      threshold={silence_threshold()},
      detected
    )

  # With silence detection off, only a lost connection takes the input off air.
  let gated =
    switch(
      id="gate_#{input_id}",
      track_sensitive=false,
      [({silence_enabled()}, stripped), ({not silence_enabled()}, peak_meter)]
    )

  let buffered =
    buffer(id="buffer_#{input_id}", buffer=input_buffer_seconds, max=10.0, gated)
  let buffer_seconds = {seconds_of_main(buffered.buffer_length())}
  let drift = drift_controller(target=input_buffer_seconds)
  let corrected = stretch(id="drift_#{input_id}", ratio=drift.ratio, buffered)
  let frame_duration = settings.frame.duration

  def on_connect() =
    log.important(label="input", "#{input_id} connected")
    drift.reset()

    # Discard a final partial frame before the next session's audio.
    let residual = buffer_seconds()
    if residual <= frame_duration() then ignore(buffered.seek(residual)) end
  end
  studio.on_connect(synchronous=true, on_connect)
  studio.on_disconnect(
    synchronous=true,
    fun () -> log.important(label="input", "#{input_id} disconnected")
  )

  def update() =
    # Trim startup bursts so the delay does not grow with every reconnect.
    let excess = buffer_seconds() - input_buffer_seconds - 0.25
    if
      excess > 0.0 and buffered.seek(excess) > 0.0
    then
      log(label="input", level=4, "#{input_id} buffer trimmed by #{excess}s")
    end
    drift.update(buffer_seconds())
  end
  corrected.on_frame(synchronous=true, update)

  # Keep pulling a standby input, so its buffer expires after a disconnect
  # and the fallback chain stops treating it as ready.
  output.dummy(
    id="drain_#{input_id}",
    fallible=true,
    register_telnet=false,
    corrected
  )

  def status() =
    let sockets = studio.sockets()
    let connected = not list.is_empty(sockets)
    let connections =
      list.map(
        fun (connection) ->
          begin
            let (peer, raw_socket) = connection
            srt_connection(
              input_id=input_id,
              peer,
              fun () -> srt.socket(raw_socket).bistats()
            )
          end,
        sockets
      )
    {
      id = input_id,
      connected = connected,
      # The detector is only pulled while silence detection is enabled.
      silent = connected and silence_enabled() and detected.is_blank(),
      ready = source.is_ready(buffered),
      buffer_seconds = float.truncate(digits=3, buffer_seconds()),
      drift_ppm = float.truncate(digits=1, drift.correction_ppm()),
      rms = stereo_dbfs(connected, rms_meter.rms()),
      peak = stereo_dbfs(connected, peak_meter.peak()),
      connections = connections
    }
  end
  input_status_providers := list.append(input_status_providers(), [status])

  corrected
end

# ---------------------------------------------------------------------------
# Emergency file
# ---------------------------------------------------------------------------

let fallback_file_ok =
  FALLBACK_PATH != ""
  and file.exists(FALLBACK_PATH)
  and (request.duration(FALLBACK_PATH) ?? 0.) > 0.

# Fetched again on every loop, so a replaced file is picked up without a
# restart.
let fallback_requests =
  request.dynamic(
    id="fallback_requests",
    retry_delay=1.0,
    fun () ->
      if
        FALLBACK_PATH != "" and file.exists(FALLBACK_PATH)
      then
        request.create(FALLBACK_PATH)
      else
        null
      end
  )
let fallback_source = source.drop.metadata(id="fallback_file", fallback_requests)

if
  fallback_file_ok
then
  log.important(label="fallback", "Emergency file OK: #{FALLBACK_PATH}")
else
  log.severe(
    label="fallback",
    "No usable emergency file. Silence is broadcast when every input fails."
  )
end

# Drop the prepared copy so the next loop reads the new file.
def reload_fallback() =
  fallback_requests.set_queue([])
  if fallback_requests.is_active() then fallback_requests.skip() end
  log.important(label="fallback", "Emergency file reloaded")
end

# ---------------------------------------------------------------------------
# Program bus
# ---------------------------------------------------------------------------

# inputs: [(name, source)] in priority order.
def create_radio(~inputs) =
  # Last resort: never let the program bus fail, so mounts stay up.
  let silence = blank(id="silence")
  let sources =
    list.append(inputs, [("fallback", fallback_source), ("none", silence)])

  let auto =
    switch(
      id="auto",
      track_sensitive=false,
      list.map(fun (item) -> ({true}, snd(item)), sources)
    )

  # A forced source wins while it is available; otherwise automatic
  # selection continues, so forcing a dead input cannot cause dead air.
  let forced_entries =
    list.map(
      fun (item) ->
        begin
          let (name, src) = item
          ({forced_source() == name}, src)
        end,
      sources
    )
  let selected =
    switch(
      id="program",
      track_sensitive=false,
      list.append(forced_entries, [({true}, auto)])
    )

  let names_by_id =
    list.map(fun (item) -> (source.id(snd(item)), fst(item)), sources)

  # Ask the switch operators which branch they picked.
  def active_source() =
    let picked = selected.selected()
    let picked =
      if
        null.defined(picked) and source.id(null.get(picked)) == source.id(auto)
      then
        auto.selected()
      else
        picked
      end
    null.case(
      picked,
      {"none"},
      fun (s) -> list.assoc(default="none", source.id(s), names_by_id)
    )
  end

  let last_active = ref("")
  def watch_active() =
    let now = active_source()
    if
      now != last_active()
    then
      log.important(label="program", "on air: #{last_active()} -> #{now}")
      last_active := now
    end
  end
  thread.run(every=0.5, watch_active)

  let program_rms =
    rms.stereo(id="program_rms", duration=level_window_seconds, selected)
  let program =
    peak.stereo(id="program_peak", duration=level_window_seconds, program_rms)

  program.{
    active_source = active_source,
    source_names = list.map(fst, sources),
    levels =
      fun () ->
        {
          rms = stereo_dbfs(true, program_rms.rms()),
          peak = stereo_dbfs(true, program.peak())
        }
  }
end

# ---------------------------------------------------------------------------
# Icecast outputs
# ---------------------------------------------------------------------------

let icecast_status_providers = ref([])

# Each output runs on its own clock behind a buffer, so a slow or failing
# Icecast connection cannot stall the program bus or the other outputs.
# send_icy: send in-band ICY metadata updates (MP3 and AAC); Ogg streams
# carry their own.
def output_icecast(~stream_id, ~mount, ~mime, ~send_icy, format, s) =
  let clocked = mksafe(buffer(id="buffer_out_#{stream_id}", s))
  let connected = ref(false)
  let sink =
    output.icecast(
      id="icecast_#{stream_id}",
      format,
      format=mime,
      host=ICECAST_HOST,
      port=ICECAST_PORT,
      user="source",
      password=ICECAST_PASSWORD,
      mount=mount,
      name=STATION_NAME,
      description=STATION_DESCRIPTION,
      genre=STATION_GENRE,
      url=STATION_URL,
      public=false,
      send_icy_metadata=send_icy,
      register_telnet=false,
      clocked
    )
  sink.on_connect(synchronous=true, fun () -> connected := true)
  sink.on_disconnect(synchronous=true, fun () -> connected := false)
  sink.on_error(
    synchronous=true,
    fun (~restart_in, err) ->
      begin
        connected := false
        log.important(
          label="icecast",
          "#{mount}: #{error.message(err)}; retrying in 3s"
        )
        restart_in(3.0)
      end
  )

  def status() =
    {stream_id = stream_id, mount = mount, connected = connected()}
  end
  icecast_status_providers := list.append(icecast_status_providers(), [status])
end

# ---------------------------------------------------------------------------
# HLS output
# ---------------------------------------------------------------------------

let hls_enabled = ref(false)
let hls_last_update = ref(null)
let hls_error = ref("")
let hls_variants = ref([])

# Unique names allow long caching and survive restarts without collisions.
def hls_segment_name(segment) =
  "#{segment.stream_name}_#{int_of_float(time())}_#{segment.position}.#{
    segment.extname
  }"
end

# streams: [(name, format)]; each name becomes "<name>.m3u8".
def output_hls(~dir, ~segment_duration, ~segments, streams, s) =
  hls_enabled := true
  hls_variants := list.map(fst, streams)

  # Isolate HLS disk writes from the program clock.
  let hls_source = mksafe(buffer(id="buffer_hls", s))
  clock.assign_new(
    id="hls_clock",
    on_error=fun (err) ->
      begin
        hls_error := "#{error.kind(err)}: #{error.message(err)}"
        log.severe(label="hls", "HLS output failed: #{hls_error()}")
      end,
    [hls_source]
  )

  let writer =
    output.file.hls(
      id="hls",
      register_telnet=false,
      playlist="master.m3u8",
      segment_duration=segment_duration,
      segments=segments,
      segments_overhead=segments + 3,
      segment_name=hls_segment_name,
      dir,
      streams,
      hls_source
    )
  writer.on_file_change(
    synchronous=true,
    fun (change) ->
      if
        change.state != "deleted" and r/\.m3u8$/.test(change.path)
      then
        hls_last_update := time()
      end
  )
  log.important(
    label="hls",
    "HLS output: #{segments} x #{segment_duration}s segments in #{dir}"
  )
end

def hls_status() =
  {
    enabled = hls_enabled(),
    error = hls_error(),
    last_update_age =
      null.map(fun (stamp) -> max(0.0, time() - stamp), hls_last_update()),
    variants = hls_variants()
  }
end

# ---------------------------------------------------------------------------
# Audio logger
# ---------------------------------------------------------------------------

let logger_enabled = ref(false)
let logger_file = ref("")
let logger_error = ref("")
let logger_is_recording = ref(fun () -> false)
let logger_apply = ref(fun () -> ())

# Records the program in one file per clock hour. A file is written in
# <dir>/recording, named after the second it was opened, and moved to <dir>
# once it is closed: at the top of every hour, when recording is switched off,
# and when the station stops. The engine uploads what is in <dir>.
#
# Recording starts and stops with the runtime setting "logger", without a
# restart.
def output_logger(~dir, ~ext, format, s) =
  logger_enabled := true
  let recording_dir = "#{dir}/recording"

  # Disk writes on their own clock, like HLS.
  let logger_source = mksafe(buffer(id="buffer_logger", s))
  clock.assign_new(
    id="logger_clock",
    on_error=fun (err) ->
      begin
        logger_error := "#{error.kind(err)}: #{error.message(err)}"
        log.severe(label="logger", "Logger failed: #{logger_error()}")
      end,
    [logger_source]
  )

  def file_name() =
    let name = "#{recording_dir}/#{int_of_float(time())}.#{ext}"
    logger_file := name
    name
  end

  def finished(closed) =
    if closed == logger_file() then logger_file := "" end
    let target = "#{dir}/#{path.basename(closed)}"
    try
      file.move(closed, target)
      log.important(label="logger", "Finished #{target}")
    catch err do
      log.severe(
        label="logger",
        "Cannot move #{closed} to #{target}: #{err.message}"
      )
    end
  end

  let writer =
    output.file(
      id="logger",
      register_telnet=false,
      start=logger_wanted(),
      # A new file at the top of every hour. The delay keeps it to one.
      reopen_when={0m0s},
      reopen_delay=5.0,
      reopen_on_error=fun (err) ->
        begin
          logger_error :=
            null.case(
              err,
              fun () -> "write error",
              fun (err) -> "#{error.kind(err)}: #{error.message(err)}"
            )
          log.severe(label="logger", "#{logger_error()}; retrying in 10s")
          10.0
        end,
      on_close=finished,
      format,
      file_name,
      logger_source
    )
  writer.on_start(
    synchronous=true,
    fun () ->
      begin
        logger_error := ""
        log.important(label="logger", "Recording to #{dir}")
      end
  )
  writer.on_stop(
    synchronous=true,
    fun () -> log.important(label="logger", "Recording stopped")
  )

  def apply() =
    if
      logger_wanted() and not writer.is_started()
    then
      writer.start()
    elsif
      not logger_wanted() and writer.is_started()
    then
      writer.stop()
    end
  end
  logger_apply := apply
  logger_is_recording := fun () -> writer.is_started()
end

def logger_status() =
  let is_recording = logger_is_recording()
  {
    enabled = logger_enabled(),
    recording = is_recording(),
    file = if logger_file() == "" then "" else path.basename(logger_file()) end,
    error = logger_error()
  }
end

# ---------------------------------------------------------------------------
# Local control API (127.0.0.1 only, used by the engine)
# ---------------------------------------------------------------------------

let now_playing = ref({title = "", artist = ""})

def read_body(req) =
  def rec collect(body) =
    let chunk = req.data()
    if
      chunk == "" or string.bytes.length(body) > 65536
    then
      body
    else
      collect(body ^ chunk)
    end
  end
  collect("")
end

def start_control_api(radio) =
  def snapshot() =
    {
      station_id = STATION_ID,
      uptime = time() - started_at,
      ready = radio.is_ready(),
      forced = forced_source(),
      active = radio.active_source(),
      silence_enabled = silence_enabled(),
      fallback_file =
        FALLBACK_PATH != "" and file.exists(FALLBACK_PATH),
      inputs = list.map(fun (provider) -> provider(), input_status_providers()),
      program = radio.levels(),
      icecast = list.map(fun (provider) -> provider(), icecast_status_providers()),
      hls = hls_status(),
      logger = logger_status(),
      now_playing = now_playing()
    }
  end

  def reply(res, code, message) =
    res.status_code(code)
    res.json(compact=true, {ok = code < 300, message = message})
  end

  harbor.http.register(
    port=HTTP_PORT,
    method="GET",
    "/status",
    fun (_, res) -> res.json(compact=true, snapshot())
  )

  # {"silence_enabled":true,"threshold_db":-45,"max_silence":15,"min_audio":5,"forced":"","logger":false}
  harbor.http.register(
    port=HTTP_PORT,
    method="POST",
    "/runtime",
    fun (req, res) ->
      try
        let json.parse (
          body
        :
          {
            silence_enabled: bool,
            threshold_db: float,
            max_silence: float,
            min_audio: float,
            forced: string,
            logger: bool?
          }
        ) = read_body(req)
        if
          body.forced != "" and not list.mem(body.forced, radio.source_names)
        then
          reply(res, 400, "unknown source #{body.forced}")
        else
          silence_enabled := body.silence_enabled
          silence_threshold := body.threshold_db
          silence_max := body.max_silence
          silence_min_audio := body.min_audio
          if
            body.forced != forced_source()
          then
            let selection =
              if body.forced == "" then "auto" else "forced " ^ body.forced end
            log.important(label="program", "source selection: #{selection}")
          end
          forced_source := body.forced
          if
            null.defined(body.logger)
          then
            logger_wanted := null.get(body.logger)
            let apply_logger = logger_apply()
            apply_logger()
          end
          reply(res, 200, "ok")
        end
      catch err : [error.json] do
        reply(res, 400, "invalid JSON: #{err.message}")
      end
  )

  harbor.http.register(
    port=HTTP_PORT,
    method="POST",
    "/reload-fallback",
    fun (_, res) ->
      begin
        reload_fallback()
        reply(res, 200, "ok")
      end
  )

  # {"title":"...","artist":"..."}
  harbor.http.register(
    port=HTTP_PORT,
    method="POST",
    "/metadata",
    fun (req, res) ->
      try
        let json.parse ({title, artist} : {title: string, artist: string?}) =
          read_body(req)
        let artist = artist ?? ""
        if
          title == ""
        then
          reply(res, 400, "missing title")
        else
          radio.insert_metadata(
            if
              artist == ""
            then
              [("title", title)]
            else
              [("artist", artist), ("title", title)]
            end
          )
          now_playing := {title = title, artist = artist}
          reply(res, 200, "ok")
        end
      catch err : [error.json] do
        reply(res, 400, "invalid JSON: #{err.message}")
      end
  )

  log.important(label="control", "Control API on 127.0.0.1:#{HTTP_PORT}")
end
