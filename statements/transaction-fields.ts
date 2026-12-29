export function isClosedStatus(status: string | null) {
  return /^(交易关闭|已关闭|已取消|已撤销)$/.test(status ?? "");
}

// Excel 1900 system. WeChat exports Beijing wall time to the nearest second.
export function excelWallTime(text: unknown) {
  if (typeof text !== "string" || !/^\d{5}(\.\d+)?$/.test(text)) return null;
  const seconds = Math.round((Number(text) - 25569) * 86400);
  return new Date(seconds * 1000).toISOString().slice(0, 19);
}
