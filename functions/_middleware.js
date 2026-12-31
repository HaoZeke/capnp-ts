const CONTENT_SIGNAL = "ai-train=yes, search=yes, ai-input=yes";

const SITE_LINK_HEADER = [
  '</.well-known/api-catalog>; rel="api-catalog"',
  '</.well-known/agent-skills/index.json>; rel="describedby"; type="application/json"',
  '</.well-known/agent-skills/capnp-ts/SKILL.md>; rel="service-doc"; type="text/markdown"',
  '</llms.txt>; rel="alternate"; type="text/markdown"',
  '</llms-full.txt>; rel="alternate"; type="text/markdown"',
  '</codemeta.json>; rel="describedby"; type="application/ld+json"',
  '</CITATION.cff>; rel="describedby"; type="text/yaml"',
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
  const url = new URL(request.url);

  if (url.pathname.startsWith("/.well-known/")) {
    const response = await context.next();
    if (response.status === 304) {
      return response;
    }
    const contentType = response.headers.get("Content-Type") || "";
    if (response.status === 404 || (response.ok && contentType.includes("text/html"))) {
      return new Response("Not Found\n", {
        status: 404,
        headers: {
          "Content-Type": "text/plain; charset=utf-8",
          "Cache-Control": "no-store",
        },
      });
    }
    return response;
  }

  if ((method === "GET" || method === "HEAD") && wantsMarkdown(request.headers.get("Accept"))) {
    for (const candidate of markdownCandidates(url.pathname)) {
      const assetUrl = new URL(candidate, url.origin);
      const assetResp = await env.ASSETS.fetch(new Request(assetUrl.toString(), { method: "GET" }));
      if (assetResp.ok) {
        const body = await assetResp.text();
        const tokens = String(Math.max(1, Math.ceil(body.length / 4)));
        const headers = new Headers(assetResp.headers);
        headers.set("Content-Type", "text/markdown; charset=utf-8");
        headers.set("Content-Signal", CONTENT_SIGNAL);
        headers.set("x-markdown-tokens", tokens);
        headers.set("X-Content-Negotiation", "markdown");
        headers.set("Link", SITE_LINK_HEADER);
        appendVaryAccept(headers);
        return new Response(method === "HEAD" ? null : body, {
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
    headers.set("Content-Signal", CONTENT_SIGNAL);
    headers.set("Link", SITE_LINK_HEADER);
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }
  return response;
}
