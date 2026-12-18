/** Recognise the player or app family from a User-Agent, for readable analytics. */
const RULES: [RegExp, string][] = [
  [/sonos/i, 'Sonos'],
  [/alexa|echo|amazon music|AlexaMediaPlayer/i, 'Amazon Alexa'],
  [/CrKey|chromecast|GoogleCast|Google Home|GStreamer souphttpsrc.*google/i, 'Google Cast'],
  [/tunein/i, 'TuneIn'],
  [/radio\.(de|net|fr|es|it|pl)|radio-?net/i, 'radio.net'],
  [/radioplayer/i, 'Radioplayer'],
  [/myTuner/i, 'myTuner'],
  [/Roku/i, 'Roku'],
  [/Bose|SoundTouch/i, 'Bose'],
  [/HEOS|Denon|Marantz/i, 'Denon / HEOS'],
  [/Yamaha|MusicCast/i, 'Yamaha'],
  [/Squeezebox|SqueezeLite|Logitech Media/i, 'Squeezebox'],
  [/Bluesound|BluOS/i, 'Bluesound'],
  [/WiiM|LinkPlay/i, 'WiiM'],
  [/vTuner|FrontierSilicon|FSL IR|Internet ?Radio|UNDOK|Reciva/i, 'Internet radio'],
  [/Kodi|XBMC/i, 'Kodi'],
  [/VLC|LibVLC/i, 'VLC'],
  [/WinampMPEG|Winamp/i, 'Winamp'],
  [/foobar2000/i, 'foobar2000'],
  [/iTunes/i, 'iTunes'],
  [/AppleCoreMedia|CoreMedia/i, 'Apple device'],
  [/NSPlayer|WMPlayer|Windows-Media-Player/i, 'Windows Media Player'],
  [/mpv|MPlayer/i, 'mpv / MPlayer'],
  [/ExoPlayer|Dalvik|okhttp|stagefright/i, 'Android app'],
  [/Lavf|ffmpeg|libav/i, 'FFmpeg'],
  [/Liquidsoap|Icecast|relay|streamripper|butt|Shoutcast/i, 'Relay or encoder'],
  [/bot|spider|crawl|monitor|uptime|pingdom|nagios|zabbix|check_http|StatusCake|Datadog/i, 'Bot or monitor'],
  [/curl|wget|python-requests|python-urllib|Go-http-client|node-fetch|axios|Java\//i, 'Script'],
  [/Edg(e|A|iOS)?\//, 'Edge'],
  [/OPR\/|Opera/, 'Opera'],
  [/Firefox|FxiOS/, 'Firefox'],
  [/Chrome|CriOS/, 'Chrome'],
  [/Safari/, 'Safari'],
];

export function clientFamily(userAgent: string): string {
  if (!userAgent.trim()) return 'Unknown';
  for (const [pattern, name] of RULES) {
    if (pattern.test(userAgent)) return name;
  }
  return 'Other';
}
