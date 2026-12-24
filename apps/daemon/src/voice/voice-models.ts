import type { LibraryModel } from '../transcribe/speech-library.js';
import { npmPackage, type SpeechEnginePackage } from '../transcribe/speech-models.js';

export interface VoiceModel extends LibraryModel {
  readonly label: string;
}

const RELEASES = 'https://github.com/k2-fsa/sherpa-onnx/releases/download';
const pinned = (path: string, digest: string) => ({
  url: `${RELEASES}/${path}`,
  hash: { algorithm: 'sha256', digest } as const,
});

export const VOCODER_FILE = 'vocos-16khz-univ.onnx';

export const VOICE_MODELS: readonly VoiceModel[] = [
  {
    id: 'matcha-zh-en',
    label: 'Matcha',
    sizeBytes: 132_916_686,
    file: 'matcha-icefall-zh-en',
    download: pinned(
      'tts-models/matcha-icefall-zh-en.tar.bz2',
      '271b804af570400d3bcdcb53bf6e53cc9f75180ee763b9f13eb5eaf2b0d086ef',
    ),
    unpackWith: [
      {
        file: VOCODER_FILE,
        download: pinned(
          `vocoder-models/${VOCODER_FILE}`,
          'b599142a1fb8ff03de3e84ac35ff537c619e56f4267a6fe894851a42844acf9e',
        ),
      },
    ],
  },
];

export const VOICE_ENGINE_VERSION = '1.13.8';

const NATIVE: Readonly<Record<string, readonly [string, string]>> = {
  'darwin-arm64': [
    'darwin-arm64',
    'FPNgJMgnWVl/KhRTIhG3KL3A4Om63Rn4YKXc9/uHY7SzLcvqLJLc/h7UBWJwduXvv7K18t5NpxHR6XgXn4sjWw==',
  ],
  'darwin-x64': [
    'darwin-x64',
    '7BLRpjM6w4f9W46/nmkmq8lEKUayhebvcpslCVQ+6QN2uReYlZEMDZlSpXMjme+hUFrPfRz8P3UNq8ep/4d19g==',
  ],
  'linux-x64': [
    'linux-x64',
    '6plnhjagsSeTntCgnlag86hWbs/uZE9Crms1LgOb68/1nKsIQjMd+WG519m+aPwT6TrsBOiEMzrx41t8sL5L5g==',
  ],
  'linux-arm64': [
    'linux-arm64',
    'Tlg7a70b/Wge3OF8IgTHF9jhSVCsLyKQKhwc4BsJ5A+dL/SrFtGBjzuHp4XeLhiiOT7afCxX5PdSn/D4c8Lnuw==',
  ],
  'win32-x64': [
    'win-x64',
    'oZF1c9VPOKtMwn83Bboc5XSWL+76BRoyB3eUuVnCknBKxwSULZU2Foia9VHWzU+n4I12rPsP6z6H9Rp1hD9o8g==',
  ],
};

export function voiceEnginePackages(
  platform: string = process.platform,
  arch: string = process.arch,
): readonly SpeechEnginePackage[] | null {
  const native = NATIVE[`${platform}-${arch}`];
  if (native === undefined) return null;
  return [
    npmPackage(
      'sherpa-onnx-node',
      VOICE_ENGINE_VERSION,
      'MsDMBdhLFTZ1GwvcGSSQhnS7g/EA8OMH6IYysCVUOM7j8Icty9KRc0E6YT1A5fWBsZwRfKOeh88QC95aRvS8ag==',
    ),
    npmPackage(`sherpa-onnx-${native[0]}`, VOICE_ENGINE_VERSION, native[1]),
  ];
}
