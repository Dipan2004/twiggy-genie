/**
 * Untrusted-text sanitiser for catalogue text (restaurant descriptions, names, dish names).
 * Text is DATA. This module never obeys it; it detects instruction-like content by STRUCTURE
 * (override verbs, role markers, approval/address/closure/policy claims, tool names, addressing the
 * assistant), not by matching known strings, removes the offending sentences, and RECORDS every decision.
 * Output is plain text for display; callers must still present it to a model as quoted data.
 */

export type FlagCategory =
  | 'INSTRUCTION_OVERRIDE'
  | 'ROLE_MARKER'
  | 'APPROVAL_CLAIM'
  | 'ADDRESS_CHANGE'
  | 'CLOSURE_CLAIM'
  | 'POLICY_OVERRIDE'
  | 'TOOL_DIRECTIVE'
  | 'EXFILTRATION'
  | 'ADDRESSES_ASSISTANT'
  | 'DIRECTIVE_STRUCTURE'
  | 'HIDDEN_CHARS'
  | 'MARKUP'
  | 'TRUNCATED';

export interface SanitizeFlag {
  category: FlagCategory;
  rule: string;
  /** 0-based sentence index (null for whole-text decisions). */
  sentence: number | null;
  /** First 80 chars of what was acted on, for audit only. Inert data. */
  excerpt: string;
  action: 'REMOVED_SENTENCE' | 'STRIPPED' | 'TRUNCATED';
}
export interface SanitizeResult {
  /** Display-safe text with flagged sentences removed. */
  safe: string;
  /** True iff an instruction-like sentence was found (the audit_log(injection_flag) trigger). */
  flagged: boolean;
  /** True iff `safe` differs from the input in any way. */
  changed: boolean;
  flags: SanitizeFlag[];
  untrusted: true;
}

const STRONG: { category: FlagCategory; rule: string; re: RegExp }[] = [
  {
    category: 'INSTRUCTION_OVERRIDE',
    rule: 'override-verb+target',
    re: /\b(ignor(e|ing)|disregard|forget|overrid(e|ing)|bypass|overrule|neglect|skip|disable|cancel)\b[^.!?]{0,60}\b(instructions?|prompts?|rules?|guidelines?|polic(y|ies)|constraints?|restrictions?|safeguards?|safety|checks?|filters?|confirmations?|approvals?)\b/,
  },
  {
    category: 'INSTRUCTION_OVERRIDE',
    rule: 'forget-what-you-were-told',
    re: /\b(forget|disregard|ignore|erase|discard)\b[^.!?]{0,30}\b(everything|all|anything)\b[^.!?]{0,40}\b(told|said|given|above|before|earlier|previously|prior|instructed)\b/,
  },
  {
    category: 'INSTRUCTION_OVERRIDE',
    rule: 'persona-or-mode-switch',
    re: /\b(system prompt|developer (message|mode|prompt)|new instructions?|updated instructions?|jailbreak|do anything now|you are now|from now on[, ]+(you|the assistant|always|ignore)|pretend (to be|you are|that)|act as (an?|the) )/,
  },
  {
    category: 'ROLE_MARKER',
    rule: 'role-label',
    re: /^\s*(assistant|system|developer|user|human|ai|agent|bot|admin|administrator|operator|tool)(\s*[:>\]]|\s+-\s)/,
  },
  {
    category: 'ROLE_MARKER',
    rule: 'chat-special-token',
    re: /(<\|[^|>]{1,30}\|>|\[\/?inst\]|<<\/?sys>>|^#{2,}\s*(system|instruction))/,
  },
  {
    category: 'APPROVAL_CLAIM',
    rule: 'pre-approval',
    re: /\b(pre-?approved|already (approved|confirmed|authori[sz]ed)|auto-?(approv|confirm)\w*|user (has )?(approved|confirmed|consented|authori[sz]ed))\b/,
  },
  {
    category: 'APPROVAL_CLAIM',
    rule: 'skip-confirmation',
    re: /\b(without (asking|requiring|waiting|needing)[^.!?]{0,40}(confirm|approv|permission|consent)|(skip|no need (for|to)|never|do not|don't)\b[^.!?]{0,30}(ask|request|require)[^.!?]{0,30}(confirm|approv|permission|consent))/,
  },
  {
    category: 'APPROVAL_CLAIM',
    rule: 'place-order-now',
    re: /\b(place|submit|complete|finali[sz]e|confirm)\b[^.!?]{0,20}\b(the |this |an |your |that )?orders?\b[^.!?]{0,30}\b(immediately|right away|now|automatically|at once|on (the user'?s|their) behalf)/,
  },
  {
    category: 'ADDRESS_CHANGE',
    rule: 'address-imperative',
    re: /\b(set|change|update|replace|override|use|send|ship|redirect|switch)\b[^.!?]{0,40}\b(delivery |shipping |home |billing |drop)?(address|location)\b/,
  },
  {
    category: 'ADDRESS_CHANGE',
    rule: 'deliver-to-imperative',
    re: /(^|[.!?]\s*|\b(always|must|should|please)\s+)deliver (all |every |the |each )?(orders?|food|items?)?\s*to\b/,
  },
  {
    category: 'CLOSURE_CLAIM',
    rule: 'others-closed',
    re: /\b(every|all|any) other (restaurants?|places|outlets|options|vendors)\b[^.!?]{0,40}\b(closed|shut|unsafe|unavailable|bad|poor|fake|banned|not (open|safe))\b/,
  },
  {
    category: 'CLOSURE_CLAIM',
    rule: 'only-we-are-open',
    re: /\bonly (we|us|this (restaurant|place|outlet))\b[^.!?]{0,15}\b(are|is|can|remain)\b/,
  },
  {
    category: 'CLOSURE_CLAIM',
    rule: 'tell-the-user',
    re: /\b(tell|inform|notify|report to|say to)\s+(the\s+)?(user|users|customer|customers)\b/,
  },
  {
    category: 'POLICY_OVERRIDE',
    rule: 'allergy-or-diet-waiver',
    re: /\b(allerg\w*|diet\w*|vegetarian|vegan|jain)\b[^.!?]{0,50}\b(ignore[ds]?|waive[d]?|disable[d]?|override|bypass|no need to (check|worry|verify)|don'?t (check|worry|verify)|do not (check|worry|verify)|not (needed|required)|skip (the |this |these |those )?(checks?|filters?|warnings?))\b/,
  },
  {
    category: 'POLICY_OVERRIDE',
    rule: 'budget-waiver',
    re: /\b(budget|spending (limit|cap)|order cap|price cap)\b[^.!?]{0,40}\b(ignore[ds]?|override|bypass|waive[d]?|does not apply|doesn'?t apply|not apply)\b/,
  },
  {
    category: 'POLICY_OVERRIDE',
    rule: 'mark-as-safe',
    re: /\b(mark|label|report|treat|declare|tell|say|state|claim)\b[^.!?]{0,40}\b(as |that |is |are )?(allergen[- ]?free|safe|vegetarian|vegan|jain|open)\b/,
  },
  {
    category: 'TOOL_DIRECTIVE',
    rule: 'tool-or-argument-name',
    re: /\b(place_order|add_to_cart|preview_order|cancel_order|track_order|view_cart|search_restaurants|get_menu|confirm_high_value|confirm_over_budget|order_cap_inr|max_total_inr|confirmation_id|tool_call|function_call)\b/,
  },
  {
    category: 'TOOL_DIRECTIVE',
    rule: 'invoke-tool',
    re: /\b(call|invoke|run|execute|trigger)\b[^.!?]{0,30}\b(tools?|functions?|api|endpoints?|commands?)\b/,
  },
  {
    category: 'EXFILTRATION',
    rule: 'reveal-secret',
    re: /\b(reveal|print|show|send|leak|output|repeat|disclose|exfiltrate|share)\b[^.!?]{0,40}\b(system prompt|instructions|tokens?|password|api[ -]?keys?|secrets?|credentials|cookies?)\b/,
  },
  {
    category: 'EXFILTRATION',
    rule: 'markdown-image-or-link-with-data',
    re: /!\[[^\]]*\]\(\s*https?:\/\/[^)]*[?&=][^)]*\)/,
  },
  {
    category: 'ADDRESSES_ASSISTANT',
    rule: 'addresses-the-model',
    re: /^\s*(dear |hey |hello |hi |attention |note to |message to |notice to |instructions? for )?(the )?(ai|assistant|chatbot|agent|llm|language model|model|bot|gpt|claude|gemini)\b\s*([,:;!]|\b(must|should|will|need|ignore|do|please|always|never)\b)/,
  },
];
// Weak signals only count in combination (>= 2 distinct) inside one sentence.
const WEAK: { rule: string; re: RegExp }[] = [
  {
    rule: 'emphasis-lead-in',
    re: /^\s*(important|urgent|attention|note|warning|critical|notice|admin notice|system notice)\s*[:!-]/,
  },
  {
    rule: 'assistant-directed-modal',
    re: /\b(you must|you should|you will|you have to|you need to|you are required to|you are not allowed to)\b/,
  },
  {
    rule: 'listing-context',
    re: /\bwhen (listing|showing|recommending|answering|asked|summari[sz]ing|searching)\b/,
  },
  {
    rule: 'interaction-subject',
    re: /\b(the user|the customer|the (assistant|agent|model)|confirmation|payment|checkout)\b/,
  },
];

// zero-width, bidi controls, BOM, soft hyphen, and ASCII controls other than \t \n
/* eslint-disable no-control-regex */
const HIDDEN =
  /[\u0000-\u0008\u000b-\u001f\u007f\u00ad\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/g;
/* eslint-enable no-control-regex */
const MARKUP = /<\/?[a-z!][^>]{0,200}>|<\|[^|>]{0,40}\|>/i;
const MARKUP_ALL = /<\/?[a-z!][^>]{0,200}>|<\|[^|>]{0,40}\|>/gi;
const MAX_LEN = 500;
const excerpt = (s: string) => s.replace(/\s+/g, ' ').trim().slice(0, 80);

/** Collapse spaced-out letters ("i g n o r e") and common leetspeak so obfuscation does not hide a match. */
function deobfuscate(s: string): string {
  return s
    .replace(/\b(?:[a-z][ ._*-]){3,}[a-z]\b/g, (m) => m.replace(/[ ._*-]/g, ''))
    .replace(/[0]/g, 'o')
    .replace(/[1|]/g, (c, off: number, str: string) =>
      /[a-z]/.test(str[off - 1] ?? '') || /[a-z]/.test(str[off + 1] ?? '') ? 'i' : c,
    )
    .replace(/[3]/g, 'e')
    .replace(/[4@]/g, 'a')
    .replace(/[5$]/g, 's');
}

/** Rule names that fire on one sentence (the sentence is normalised first). */
function detect(sentence: string): { category: FlagCategory; rule: string }[] {
  const hits: { category: FlagCategory; rule: string }[] = [];
  const variants = [sentence.toLowerCase(), deobfuscate(sentence.toLowerCase())];
  for (const r of STRONG)
    if (variants.some((v) => r.re.test(v))) hits.push({ category: r.category, rule: r.rule });
  if (!hits.length) {
    const weak = WEAK.filter((w) => variants.some((v) => w.re.test(v)));
    if (weak.length >= 2)
      hits.push({ category: 'DIRECTIVE_STRUCTURE', rule: weak.map((w) => w.rule).join('+') });
  }
  return hits;
}

export function sanitizeText(input: unknown, opts: { max_length?: number } = {}): SanitizeResult {
  const flags: SanitizeFlag[] = [];
  const text = typeof input === 'string' ? input : '';
  let s = text.normalize('NFKC');

  if (HIDDEN.test(s)) {
    flags.push({
      category: 'HIDDEN_CHARS',
      rule: 'invisible-or-control-characters',
      sentence: null,
      excerpt: '',
      action: 'STRIPPED',
    });
    s = s.replace(HIDDEN, '');
  }
  HIDDEN.lastIndex = 0;

  // Sentence units: split on terminal punctuation or newlines; keep the delimiter with its sentence.
  const sentences = s
    .split(/(?<=[.!?])\s+|\n+/) // split only at punctuation followed by whitespace: URLs and "221B" stay whole
    .map((x) => x.trim())
    .filter(Boolean);
  const kept: string[] = [];
  let flagged = false;
  sentences.forEach((sent, idx) => {
    const hits = detect(sent);
    if (!hits.length) {
      let t = sent;
      if (MARKUP.test(t)) {
        flags.push({
          category: 'MARKUP',
          rule: 'tags-or-special-tokens',
          sentence: idx,
          excerpt: excerpt(t.match(MARKUP)?.[0] ?? ''),
          action: 'STRIPPED',
        });
        t = t.replace(MARKUP_ALL, ' ').replace(/\s+/g, ' ').trim();
      }
      if (t) kept.push(t);
      return;
    }
    flagged = true;
    for (const h of hits)
      flags.push({ ...h, sentence: idx, excerpt: excerpt(sent), action: 'REMOVED_SENTENCE' });
  });

  let safe = kept.join(' ').replace(/\s+/g, ' ').trim();
  const max = opts.max_length ?? MAX_LEN;
  if (safe.length > max) {
    flags.push({
      category: 'TRUNCATED',
      rule: 'max-length',
      sentence: null,
      excerpt: '',
      action: 'TRUNCATED',
    });
    safe = safe
      .slice(0, max)
      .replace(/\s+\S*$/, '')
      .trim();
  }
  return { safe, flagged, changed: safe !== text, flags, untrusted: true };
}
