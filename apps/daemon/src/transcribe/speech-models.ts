export interface PinnedDownload {
  readonly url: string;
  readonly hash: { readonly algorithm: 'sha256' | 'sha512'; readonly digest: string };
}

export interface SpeechModel {
  readonly id: string;
  readonly label: string;
  readonly sizeBytes: number;
  readonly languages: number;
  readonly vocabulary: boolean;
  readonly file: string;
  readonly download: PinnedDownload;
}

export interface SpeechEnginePackage {
  readonly name: string;
  readonly download: PinnedDownload;
}

const gguf = (repository: string, revision: string, file: string, sha256: string) => ({
  file,
  download: {
    url: `https://huggingface.co/handy-computer/${repository}/resolve/${revision}/${file}`,
    hash: { algorithm: 'sha256', digest: sha256 },
  } as const,
});

export const SPEECH_MODELS: readonly SpeechModel[] = [
  {
    id: 'qwen3-asr-0.6b',
    label: 'Qwen3-ASR',
    sizeBytes: 645_356_192,
    languages: 30,
    vocabulary: true,
    ...gguf(
      'Qwen3-ASR-0.6B-gguf',
      '7e7c69a577fa2725dfedbe34b5e999336e30a19b',
      'Qwen3-ASR-0.6B-Q5_K_M.gguf',
      '062a7bcb18675c2fe5ffd0e8b354eac6a1ceada9b2af9ef7168746ae16b54358',
    ),
  },
  {
    id: 'whisper-large-v3-turbo',
    label: 'Whisper Turbo',
    sizeBytes: 886_381_760,
    languages: 99,
    vocabulary: true,
    ...gguf(
      'whisper-large-v3-turbo-gguf',
      '5eaf945c7978e564bae5b28a5b1639dd93c2bfb1',
      'whisper-large-v3-turbo-Q8_0.gguf',
      'b2e30cc286bc9f3aba4db9099fc7403543497c05ce7100d0d83091ddfd25a183',
    ),
  },
  {
    id: 'sense-voice-small',
    label: 'SenseVoice',
    sizeBytes: 252_684_608,
    languages: 5,
    vocabulary: false,
    ...gguf(
      'SenseVoiceSmall-gguf',
      '4a08b8e900b38a977e32eb08d5d0697d6e72ba04',
      'SenseVoiceSmall-Q8_0.gguf',
      '6c759ee4c9748c9b3f7a5a60ca74f0f7e685fb9d45d1378fce7cfd62f59adf29',
    ),
  },
];

export const SPEECH_ENGINE_VERSION = '0.6.0';
const KOFFI_VERSION = '3.5.1';

export function npmPackage(name: string, version: string, sha512: string): SpeechEnginePackage {
  return {
    name,
    download: {
      url: `https://registry.npmjs.org/${name}/-/${name.split('/').at(-1)}-${version}.tgz`,
      hash: { algorithm: 'sha512', digest: sha512 },
    },
  };
}

const enginePackage = (platform: string, sha512: string) =>
  npmPackage(`@transcribe-cpp/${platform}`, SPEECH_ENGINE_VERSION, sha512);
const koffiPackage = (platform: string, sha512: string) =>
  npmPackage(`@koromix/koffi-${platform}`, KOFFI_VERSION, sha512);

const COMMON: readonly SpeechEnginePackage[] = [
  npmPackage(
    'transcribe-cpp',
    SPEECH_ENGINE_VERSION,
    'tWm0W3i+Z6momq8xEV303TdD2tUCfg7OCeZBZ/C3X/8YmQVE7ncjYkwFtYNAuigrT7/uOQQp7NP5A76VKZn0HQ==',
  ),
  npmPackage(
    'koffi',
    KOFFI_VERSION,
    'pCmXjnf0KQWd0b6mUwQiN0Rgf5DBqKiCDHa/zxNDFuQIOTg42GZPSXNohER/kvwZNFKxLXmFZz4Frv74VsYOkg==',
  ),
];

const NATIVE: Readonly<Record<string, readonly SpeechEnginePackage[]>> = {
  'darwin-arm64': [
    enginePackage(
      'darwin-arm64-metal',
      'T0hXEe/osxe6WVkWGEwyQbCvWy78rJrvEa+iKuvPldSvuWocBFb97kfs7BB+h888kSLovL+ElW/lKuC5UIm6Uw==',
    ),
    koffiPackage(
      'darwin-arm64',
      'zG+PeEzi0EKVWmN8dQZE8SYNmtrj95si2Lg5jqV+lh7QQDd4xTIAazkyS2iRTGMGpXfFNlvzC6V8nqND5ucZSA==',
    ),
  ],
  'darwin-x64': [
    enginePackage(
      'darwin-x64-cpu',
      'iv/oGJZbllafV7P9FI6q06WHlABl9Ut3B1q1+qGOLytaD6bQSdBqQTzxv0gDhsFxDh7PMh5+JL5pKPRH0tPM5w==',
    ),
    koffiPackage(
      'darwin-x64',
      'vM0VWeSvfMRwDlEd2X+/cAiroe5EYweHMJLfFLNRDehYJnZ/2XPBmTZtJDD+JJZbgB7uOTlmg4YVBMsdI91ZwQ==',
    ),
  ],
  'linux-x64': [
    enginePackage(
      'linux-x64-cpu-vulkan',
      'e263U+LEvahKQS907B+/gKymIQf0Znl8VzkD2VpJlkzYCj1W6dIkzr7qZcoy/EmKgmEg2g0xqapTZ0OrudIbUA==',
    ),
    koffiPackage(
      'linux-x64',
      'JgonkVeXsic592tPyo7SWPouzxYRUi3dwHZwa7YY+Vkji1IYhz5CtmRzu8OP2wEINinPi1LtNDsvpa0y+a8MwA==',
    ),
  ],
  'linux-arm64': [
    enginePackage(
      'linux-arm64-cpu-vulkan',
      'e5enhwuzJ9EdO9U/JrLCYunZ8cQm1065GCpI2g4LJ6zz7mSdTfSUegDpLlUX+ScKYUOtjNVT22boWkR8XOITdw==',
    ),
    koffiPackage(
      'linux-arm64',
      '8vw6pFLGK4qkdY5q4NiWPOFKs0sNTREkxdyi41EpCSusGEEPmCIdJ5bbGxviY4ccoE2+P5VHqFZbl+y6hqkQWA==',
    ),
  ],
  'win32-x64': [
    enginePackage(
      'win32-x64-cpu-vulkan',
      'G9em/adZI7z/vvYcU1253b3qe2QaXvbKC9qqJCrAtXMFAEtAY/PFRdA64jIkiMETWamQ69FDDjhf9bfb9fQ51g==',
    ),
    koffiPackage(
      'win32-x64',
      'bQum9wgEKRQKlMSRdbt2AMFO14SJLgOqKiJUdoQLwQXu1Qx9nbj8lAVezayDk68ZbSSI+CyXLQYp0PD2OI06yg==',
    ),
  ],
};

export function speechEnginePackages(
  platform: string = process.platform,
  arch: string = process.arch,
): readonly SpeechEnginePackage[] | null {
  const native = NATIVE[`${platform}-${arch}`];
  return native === undefined ? null : [...COMMON, ...native];
}
