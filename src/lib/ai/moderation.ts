/**
 * Zero-cost pre-LLM moderation filter for inbound WhatsApp messages.
 *
 * Catches profanity, slurs, abusive insults, and sexually suggestive content
 * in English, Singlish, and Sinhala BEFORE any OpenAI/Anthropic call is made —
 * saving 100% of LLM token cost and immediately pausing the AI for human review.
 */

const ENGLISH_PROFANITY_RE =
  /\b(f+u+c+k+(?:ing|ed|er|ers|s)?|b+i+t+c+h+(?:es|ing)?|a+s+s+h+o+l+e+s?|b+a+s+t+a+r+d+s?|s+h+i+t+(?:ty|s)?|m+o+t+h+e+r+f+u+c+k+(?:er|ing)?|c+u+n+t+s?|d+i+c+k+s?|c+o+c+k+s?|p+u+s+s+y+|s+l+u+t+s?|w+h+o+r+e+s?|b+u+l+l+s+h+i+t+|w+t+f+|s+t+f+u+|d+u+m+b+a+s+s+)\b/i

const SEXUAL_HARASSMENT_RE =
  /(\b(horny|nudes?|naked|boobs?|tits|blowjob|handjob|send\s+nudes|be\s+my\s+honey|crazy\s+daddy|sugar\s+daddy|sexy\s+daddy)\b|🫦)/i

const SINHALA_SINGLISH_ABUSE_RE =
  /(\b(hutt(?:a|o|i|ige)?|huthth(?:a|o|i|ige)?|pakay(?:a|o)?|paka|kariy(?:a|o)?|wes(?:i|ige|a)|ponnay(?:a|o)?|ball(?:a|i|o)|puka|huththo|hutto)\b|හුත්ත|පකයා|පක|වේසි|කැරියා|පොන්නයා)/i

export interface ModerationResult {
  flagged: boolean
  category: 'profanity' | 'harassment' | null
}

export function detectInappropriateMessage(text: string): ModerationResult {
  if (!text || !text.trim()) return { flagged: false, category: null }
  if (ENGLISH_PROFANITY_RE.test(text) || SINHALA_SINGLISH_ABUSE_RE.test(text)) {
    return { flagged: true, category: 'profanity' }
  }
  if (SEXUAL_HARASSMENT_RE.test(text)) {
    return { flagged: true, category: 'harassment' }
  }
  return { flagged: false, category: null }
}

export const INAPPROPRIATE_FLAG_REPLY =
  'Please keep this chat respectful. Your message has been flagged for inappropriate language, so our AI assistant has been paused and this conversation has been forwarded to a human team member.'
