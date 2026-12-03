export type YesNo = "yes" | "no" | "unclear";

// Any "n't" contraction is negative ("I'd rather you didn't, okay"), with or without the apostrophe.
const NO =
  /\b(no|nope|nah|not|\w+n't|(do|does|did|is|are|was|were|wo|would|ca|could|should|has|have|had|must|need|ai)nt|never|stop|cancel|abort|wait|negative|deny|denied|hold on|hold off)\b/;
const YES =
  /\b(yes|yeah|yep|yup|yea|sure|ok|okay|alright|all right|go ahead|go for it|do it|please do|approve|approved|affirmative|of course|absolutely|definitely|fine|sounds good)\b/;

/**
 * Reads a spoken answer to a yes/no question. Anything negative wins ("yes, no wait" is a no), so
 * only a clear yes approves; no recognisable answer (silence, mishearing) is `unclear`.
 */
export function parseYesNo(transcript: string): YesNo {
  const text = transcript
    .toLowerCase()
    .replace(/[’`]/g, "'")
    .replace(/[^a-z' ]+/g, " ");
  if (NO.test(text)) return "no";
  if (YES.test(text)) return "yes";
  return "unclear";
}
