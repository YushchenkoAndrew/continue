/** The same page whichever way it is written; without what only counts visitors. */
export function sameAddress(raw: string): string {
  try {
    const u = new URL(raw);
    u.hash = "";
    for (const k of [...u.searchParams.keys()])
      if (/^(utm_\w+|gclid|fbclid|ref|ref_src)$/i.test(k))
        u.searchParams.delete(k);
    return `${u.host.replace(/^www\./, "")}${u.pathname.replace(/\/+$/, "")}${u.search}`;
  } catch {
    return raw;
  }
}
