// hls.js ships types for its full build only. The light build (no subtitles,
// alternate audio tracks or DRM, none of which audio streams use) has the same API.
declare module 'hls.js/light' {
  export { default } from 'hls.js';
  export * from 'hls.js';
}
