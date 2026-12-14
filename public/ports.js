export function normalizePortId(value) {
  if (!['number', 'string'].includes(typeof value) || !/^\d+$/.test(String(value).trim())
      || !Number.isSafeInteger(Number(value)) || Number(value) < 1) {
    throw new Error('端口号必须为正整数');
  }
  return String(Number(value));
}

export function normalizePortIds(rawPorts) {
  if (!Array.isArray(rawPorts) || !rawPorts.length) throw new Error('请至少选择一个目标端口');
  return [...new Set(rawPorts.map(normalizePortId))].sort((a, b) => Number(a) - Number(b));
}

export function formatPortArrToStr(portIds, separator = ',') {
  const nums = [
    ...new Set(
      (portIds || [])
        .map((p) => Number(p))
        .filter((n) => Number.isInteger(n) && n > 0)
    ),
  ].sort((a, b) => a - b);
  if (nums.length === 0) return '';
  const ranges = [];
  let start = nums[0];
  let prev = nums[0];
  for (let i = 1; i < nums.length; i++) {
    if (nums[i] === prev + 1) {
      prev = nums[i];
    } else {
      ranges.push(start === prev ? `${start}` : `${start}-${prev}`);
      start = nums[i];
      prev = nums[i];
    }
  }
  ranges.push(start === prev ? `${start}` : `${start}-${prev}`);
  return ranges.join(separator);
}
