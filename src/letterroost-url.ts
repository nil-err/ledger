// Only the operator-supplied site can determine the origin of a mail link.
export function mailBase(value?: string) {
  if (!value || !/^https?:\/\//i.test(value)) return;
  const url = URL.parse(value);
  if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) return;
  return url.href.replace(/\/+$/, "");
}

export function mailSource(raw: string, base?: string) {
  try {
    const data = JSON.parse(raw);
    const id = data?._letterroost_message_id;
    if (typeof id !== "string" || !/^[\w-]{1,128}$/.test(id)) return;
    const site = mailBase(base);
    const title = [data._mail_subject, data._mail_received_at, id]
      .filter(v => typeof v === "string" && v).join(" · ");
    return { title, href: site ? site + "/api/messages/" + id + "/raw" : undefined };
  } catch {
    return;
  }
}
