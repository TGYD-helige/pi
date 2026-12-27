import type { Message } from '@earendil-works/pi-roam/v1/worker';

const notice = '[truncated]\n';
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

// Each UTF-16 code unit encodes to at most six bytes even with JSON escapes.
export function textTail(value: string, budget: number) {
  if (value.length <= budget && bytes(value) <= budget) return value;
  const length = Math.floor((budget - bytes(notice)) / 6);
  if (length <= 0) return '';
  const start = value.length - length;
  const first = value.charCodeAt(start);
  return notice + value.slice(first >= 0xdc00 && first <= 0xdfff ? start + 1 : start);
}

// Budget the serialized array, including separators and message metadata.
export function historyWindow(history: Message[], mode: 'all' | 'text' | 'turns') {
  const selected: Message[] = [];
  let remaining = 6 * 1024 * 1024 - 1;
  for (let i = history.length - 1; i >= 0; i--) {
    const message = history[i];
    if (!message) continue;
    if (mode === 'turns' && message.role !== 'assistant' && message.role !== 'user') continue;
    const content = message.content;
    const blocks =
      typeof content === 'string' ? undefined : content.filter((block) => block.type === 'text');
    if (mode !== 'all' && blocks && !blocks.length) continue;
    const item = mode === 'all' || !blocks ? message : { ...message, content: blocks };
    const size = bytes(item) + 1;
    if (size <= remaining) {
      selected.push(item as Message);
      remaining -= size;
      continue;
    }
    if (selected.length) break;
    const text = typeof content === 'string' ? content : blocks?.map((c) => c.text).join('\n');
    if (!text) continue;
    const clip = (value: string) => ({
      ...item,
      content: typeof content === 'string' ? value : [{ type: 'text', text: value }],
    });
    const budget = remaining - 1 - bytes(clip('')) + bytes('');
    if (budget <= bytes(notice)) continue;
    selected.push(clip(textTail(text, budget)) as Message);
    break;
  }
  return selected.reverse();
}

// Bound traces before serialization. Six bytes covers even escaped UTF-16
// code units. Stop descending as soon as the frame would exceed its budget.
export function fitsTrace(value: unknown) {
  let budget = 6 * 1024 * 1024;
  function visit(item: unknown, depth: number): boolean {
    budget -= 32;
    if (typeof item === 'string') budget -= item.length * 6;
    if (budget < 0 || depth > 48) return false;
    if (Array.isArray(item)) {
      if (item.length * 32 > budget) return false;
      for (const child of item) if (!visit(child, depth + 1)) return false;
    } else if (item && typeof item === 'object') {
      for (const key in item) {
        if (!Object.hasOwn(item, key)) continue;
        budget -= key.length * 6;
        if (!visit((item as Record<string, unknown>)[key], depth + 1)) return false;
      }
    }
    return true;
  }
  return visit(value, 0);
}
