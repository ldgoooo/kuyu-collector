const normalize = (value) => String(value || '').replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();

export function yuanbaoInteractiveCardDetails(value) {
  const text = normalize(value);
  const skip = text.match(/跳过\s*所有\s*[（(]?\s*\d+\s*(?:s|秒)\s*[）)]?/i);
  const step = text.match(/(?:^|\s)(\d{1,2})\s*\/\s*(\d{1,2})(?=\s|$)/);
  if (!skip || !step) return null;
  return {
    step: `${step[1]}/${step[2]}`,
    skipLabel: skip[0].trim(),
    text: String(value || '').slice(0, 2000)
  };
}
