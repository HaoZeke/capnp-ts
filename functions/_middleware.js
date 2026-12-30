// Cloudflare Pages middleware: serves per-page Markdown mirrors when a client
// explicitly requests `Accept: text/markdown` ahead of HTML.

const SITE_LINK_HEADER = [
  '</llms.txt>; rel="alternate"; type="text/markdown"',
  '</llms-full.txt>; rel="alternate"; type="text/markdown"',
  '</codemeta.json>; rel="describedby"; type="application/ld+json"',
  '</CITATION.cff>; rel="describedby"; type="text/yaml"',
  '</.well-known/agent-skills/index.json>; rel="service-doc"; type="application/json"',
].join(", ");

function wantsMarkdown(acceptHeader) {
  if (!acceptHeader) return false;
  let mdQ = -1;
  let htmlQ = -1;
  for (const part of acceptHeader.split(",")) {
    const pieces = part.trim().split(";").map((s) => s.trim().toLowerCase());
    const media = pieces[0];
    let q = 1.0;
    for (const param of pieces.slice(1)) {
      if (param.startsWith("q=")) {
        const parsed = Number.parseFloat(param.slice(2));
        if (!Number.isNaN(parsed)) q = parsed;
      }
    }
    if (media === "text/markdown" || media === "text/x-markdown") {
      mdQ = Math.max(mdQ, q);
    } else if (media === "text/html" || media === "application/xhtml+xml") {
      htmlQ = Math.max(htmlQ, q);
    }
  }
  return mdQ > 0 && mdQ >= htmlQ;
}

function markdownCandidates(pathname) {
  if (pathname === "/" || pathname === "/index.html" || pathname === "/index") {
    return ["/index.md", "/llms.txt"];
  }
  if (pathname.endsWith(".html")) {
    return [pathname.slice(0, -5) + ".md"];
  }
  if (pathname.endsWith("/")) {
    const stem = pathname.slice(0, -1);
    return [stem + "/index.md", stem + ".md"];
  }
  if (!pathname.includes(".", pathname.lastIndexOf("/"))) {
    return [pathname + ".md"];
  }
  return [];
}

function appendVaryAccept(headers) {
  const existing = headers.get("Vary");
  if (!existing) {
    headers.set("Vary", "Accept");
  } else if (!existing.toLowerCase().split(",").map((s) => s.trim()).includes("accept")) {
    headers.set("Vary", `${existing}, Accept`);
  }
}

export async function onRequest(context) {
  const { request, env } = context;
  const method = request.method.toUpperCase();
  if ((method === "GET" || method === "HEAD") && wantsMarkdown(request.headers.get("Accept"))) {
    const url = new URL(request.url);
    for (const candidate of markdownCandidates(url.pathname)) {
      const assetUrl = new URL(candidate, url.origin);
      const assetResp = await env.ASSETS.fetch(new Request(assetUrl.toString(), { method }));
      if (assetResp.ok) {
        const headers = new Headers(assetResp.headers);
        headers.set("Content-Type", "text/markdown; charset=utf-8");
        headers.set("X-Content-Negotiation", "markdown");
        headers.set("Link", SITE_LINK_HEADER);
        appendVaryAccept(headers);
        return new Response(method === "HEAD" ? null : assetResp.body, {
          status: assetResp.status,
          headers,
        });
      }
    }
  }

  const response = await context.next();
  const contentType = response.headers.get("Content-Type") || "";
  if (contentType.includes("text/html")) {
    const headers = new Headers(response.headers);
    appendVaryAccept(headers);
    if (!headers.has("Link")) {
      headers.set("Link", SITE_LINK_HEADER);
    }
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }
  return response;
}
