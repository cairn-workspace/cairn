export const DONE_MS = 600;
export const PAUSE_MS = 1200;
export const UNFINISHED_MS = 4000;
const QUIET_LEVEL = 0.35;
const CUT_IN_LEVEL = 0.15;
const CUT_IN_MS = 400;
const CUT_IN_WITHIN_MS = 700;
const ECHO_SETTLES_MS = 500;
const LEAST_VOICE = 0.08;
const VOICE_SHARE = 0.4;
const FLOOR_RISE = 0.01;
const PEAK_FALL = 0.01;

const AUTOMATIC_STOP = /[\s.\u3002]+$/;
const ASKED =
  /([?\uff1f]|\u5417|\u5462|\u600e\u4e48\u6837|\u600e\u4e48\u529e|\u4e3a\u4ec0\u4e48|\u4ec0\u4e48\u65f6\u5019|\u591a\u5c11|\u54ea\u91cc|\u662f\u8c01|\u51e0\u70b9|\u597d\u4e0d\u597d|\u884c\u4e0d\u884c|\u5bf9\u4e0d\u5bf9|right|okay)$/i;
const EITHER_OR = /(.)[\u4e0d\u6ca1]\1/;
const ANSWERED = /^(\u597d|\u597d\u7684|\u597d\u554a|\u53ef\u4ee5|\u53ef\u4ee5\u7684|\u884c|\u5bf9|\u5bf9\u7684|\u662f|\u662f\u7684|\u4e0d|\u4e0d\u7528|\u4e0d\u7528\u4e86|\u4e0d\u8981|\u6ca1\u6709|\u6ca1\u4e86|\u55ef|\u55ef\u55ef|\u5c31\u8fd9\u6837|\u5148\u8fd9\u6837|\u5148\u8fd9\u6837\u5427|yes|yeah|yep|no|nope|ok|okay|sure|thanks|thank you|go ahead|never mind)$/i;
const CARRIES_ON =
  /([,\uff0c\u3001:\uff1a…—-]|\u7136\u540e|\u4f46\u662f|\u53ef\u662f|\u4e0d\u8fc7|\u56e0\u4e3a|\u6240\u4ee5|\u5982\u679c|\u8981\u662f|\u5047\u5982|\u800c\u4e14|\u5e76\u4e14|\u6216\u8005|\u8fd8\u6709|\u4ee5\u53ca|\u6bd4\u5982|\u4f8b\u5982|\u6bd4\u5982\u8bf4|\u4e5f\u5c31\u662f\u8bf4|\u7684\u8bdd|\u7684\u65f6\u5019|\u9664\u4e86|\u5173\u4e8e|\u5bf9\u4e8e|\u5305\u62ec|\u53e6\u5916|\u9996\u5148|\u5176\u6b21|\u63a5\u7740|\u548c|\u8ddf|\u628a|\u88ab|\u4e0e|\u6216|\u4ece)$/;
const TRAILS_OFF = /.(\u55ef|\u5443|\u989d|\u90a3\u4e2a|\u5c31\u662f\u8bf4)$/;
const CARRIES_ON_EN =
  /\b(and|or|but|so|because|the|a|an|to|of|with|for|in|on|at|from|by|if|that|which|when|while|then|than|my|your|our|its|is|are|was|like|um|uh|also|maybe)$/i;

export function turnWaitMs(words: string): number {
  const said = words.trim().replace(AUTOMATIC_STOP, "");
  if (!said) return UNFINISHED_MS;
  if (ANSWERED.test(said)) return DONE_MS;
  if (CARRIES_ON.test(said) || TRAILS_OFF.test(said) || CARRIES_ON_EN.test(said)) return UNFINISHED_MS;
  return ASKED.test(said) || EITHER_OR.test(said) ? DONE_MS : PAUSE_MS;
}

export function createVoiceWatch() {
  let floor: number | null = null;
  let peak = 0;
  let voiceAt = 0;
  return (level: number, at: number): number => {
    if (floor === null) {
      floor = level;
      peak = level;
      voiceAt = at;
    }
    floor = level < floor ? level : floor + (level - floor) * FLOOR_RISE;
    peak = level > peak ? level : peak - (peak - floor) * PEAK_FALL;
    if (level > floor + Math.max(LEAST_VOICE, (peak - floor) * VOICE_SHARE)) voiceAt = at;
    return at - voiceAt;
  };
}

export const isLoud = (level: number) => level > CUT_IN_LEVEL;

export function createCutInWatch(everyMs: number) {
  let loud: number[] = [];
  return (level: number, at: number, playingSince: number): boolean => {
    if (isLoud(level) && at - playingSince > ECHO_SETTLES_MS) loud.push(at);
    loud = loud.filter((then) => at - then < CUT_IN_WITHIN_MS);
    if (loud.length * everyMs < CUT_IN_MS) return false;
    loud = [];
    return true;
  };
}

export function endOfTurn(now: { words: string; unchangedMs: number; quietMs: number; level: number }): boolean {
  return now.words.trim().length > 0 && Math.min(now.unchangedMs, now.quietMs) >= turnWaitMs(now.words) && now.level < QUIET_LEVEL;
}
