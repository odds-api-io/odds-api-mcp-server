export function mask(value: string): string {
  return value.length <= 4 ? "****" : `****${value.slice(-4)}`;
}

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

export function htmlPage(title: string, body: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>
body{font-family:system-ui,-apple-system,sans-serif;max-width:28rem;margin:4rem auto;padding:0 1.25rem;color:#111;line-height:1.5}
h1{font-size:1.35rem}
button{font:inherit;padding:.6rem 1.1rem;border-radius:.5rem;border:1px solid #111;background:#111;color:#fff;cursor:pointer;margin:.25rem .5rem .25rem 0}
button.secondary{background:#fff;color:#111}
.tag{font-size:.8rem;padding:.1rem .45rem;border-radius:.4rem;background:#fde68a;color:#78350f;font-weight:600}
</style>
</head>
<body>
${body}
</body>
</html>`;
}
