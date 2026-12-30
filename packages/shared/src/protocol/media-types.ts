// The video and audio files Cairn plays, by lower-case extension: the server streams each with this media type and
// the web opens it in the media lightbox. One list, so a file the server serves as media always plays.

export const VIDEO_MEDIA_TYPES: Readonly<Record<string, string>> = {
  mp4: 'video/mp4',
  m4v: 'video/mp4',
  webm: 'video/webm',
  mov: 'video/quicktime',
  ogv: 'video/ogg',
  mkv: 'video/x-matroska',
};

export const AUDIO_MEDIA_TYPES: Readonly<Record<string, string>> = {
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  ogg: 'audio/ogg',
  m4a: 'audio/mp4',
  flac: 'audio/flac',
};

export const isVideoExt = (ext: string): boolean => Object.hasOwn(VIDEO_MEDIA_TYPES, ext);

export const isAudioExt = (ext: string): boolean => Object.hasOwn(AUDIO_MEDIA_TYPES, ext);
