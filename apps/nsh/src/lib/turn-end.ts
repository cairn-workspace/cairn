export const DONE_MS = 600;
export const PAUSE_MS = 1200;
export const UNFINISHED_MS = 4000;
const QUIET_LEVEL = 0.35;

const AUTOMATIC_STOP = /[\s.。]+$/;
const ASKED =
  /([?？]|吗|呢|怎么样|怎么办|为什么|什么时候|多少|哪里|是谁|几点|好不好|行不行|对不对|right|okay)$/i;
const EITHER_OR = /(.)[不没]\1/;
const ANSWERED = /^(好|好的|好啊|可以|可以的|行|对|对的|是|是的|不|不用|不用了|不要|没有|没了|嗯|嗯嗯|就这样|先这样|先这样吧|yes|yeah|yep|no|nope|ok|okay|sure|thanks|thank you|go ahead|never mind)$/i;
const CARRIES_ON =
  /([,，、:：…—-]|然后|但是|可是|不过|因为|所以|如果|要是|假如|而且|并且|或者|还有|以及|比如|例如|比如说|也就是说|的话|的时候|除了|关于|对于|包括|另外|首先|其次|接着|和|跟|把|被|与|或|从)$/;
const TRAILS_OFF = /.(嗯|呃|额|那个|就是说)$/;
const CARRIES_ON_EN =
  /\b(and|or|but|so|because|the|a|an|to|of|with|for|in|on|at|from|by|if|that|which|when|while|then|than|my|your|our|its|is|are|was|like|um|uh|also|maybe)$/i;

export function turnWaitMs(words: string): number {
  const said = words.trim().replace(AUTOMATIC_STOP, "");
  if (!said) return UNFINISHED_MS;
  if (ANSWERED.test(said)) return DONE_MS;
  if (CARRIES_ON.test(said) || TRAILS_OFF.test(said) || CARRIES_ON_EN.test(said)) return UNFINISHED_MS;
  return ASKED.test(said) || EITHER_OR.test(said) ? DONE_MS : PAUSE_MS;
}

export function endOfTurn(now: { words: string; unchangedMs: number; level: number }): boolean {
  return now.words.trim().length > 0 && now.unchangedMs >= turnWaitMs(now.words) && now.level < QUIET_LEVEL;
}
