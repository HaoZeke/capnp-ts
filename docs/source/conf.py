import hashlib
import json
import re
import shutil
from pathlib import Path

project = "capnp-ts"
copyright = "2026, Rohit Goswami"
author = "Rohit Goswami"
release = "0.3.0"

extensions = [
    "sphinx_copybutton",
    "sphinx_design",
    "sphinx_sitemap",
    "sphinxcontrib.mermaid",
]

templates_path = ["_templates"]
exclude_patterns = ["_build", "skills"]

html_theme = "shibuya"
html_static_path = ["_static"]
html_css_files = ["navigation.css", "custom.css", "services.css"]
html_favicon = "_static/favicon.svg"
html_extra_path = [
    "llms.txt",
    "robots.txt",
    "_headers",
    "_routes.json",
    "404.html",
    "capnp-ts-badge.svg",
    "capnp-ts-badge-light.svg",
    "capnp-ts-shield.svg",
    "capnp-ts-shield-light.svg",
    "uses-capnp-ts.svg",
    "uses-capnp-ts-light.svg",
    "badge-endpoint.json",
    "uses-badge-endpoint.json",
]
html_title = "capnp-ts documentation"
html_baseurl = "https://capnp-ts.rgoswami.me/"
sitemap_url_scheme = "{link}"
sitemap_locales = [None]
sitemap_excludes = ["search.html", "genindex.html", "404.html"]

html_context = {
    "source_type": "github",
    "source_user": "HaoZeke",
    "source_repo": "capnp-ts",
    "source_version": "main",
    "source_docs_path": "/docs/orgmode/",
}

html_sidebars = {
    "**": [
        "sidebars/localtoc.html",
        "sidebars/repo-stats.html",
        "sidebars/edit-this-page.html",
    ],
}

html_theme_options = {
    "github_url": "https://github.com/HaoZeke/capnp-ts",
    "accent_color": "blue",
    "dark_code": True,
    "show_ai_links": False,
    "globaltoc_expand_depth": 1,
    "nav_links": [
        {
            "title": "Getting started",
            "url": "getting-started",
            "summary": "Install and a first message",
        },
        {
            "title": "Usage",
            "url": "usage",
            "summary": "Builders, lists, codecs, and views",
        },
        {
            "title": "Architecture",
            "url": "architecture",
            "summary": "Runtime and capnpc-ts",
        },
        {
            "title": "RPC",
            "url": "rpc",
            "summary": "Levels 1-3 vat, pipelining, and membranes",
        },
        {
            "title": "Parity",
            "url": "parity",
            "summary": "Cap'n Proto 1.4.0 coverage",
        },
        {
            "title": "Reference",
            "url": "reference",
            "summary": "Public exports across all three packages",
        },
        {
            "title": "Ecosystem",
            "children": [
                {
                    "title": "c-capnproto",
                    "url": "https://c-capnproto.rgoswami.me",
                    "summary": "Pure C runtime and capnpc-c",
                    "external": True,
                },
                {
                    "title": "capnp-fortran",
                    "url": "https://capnp-fortran.rgoswami.me",
                    "summary": "Modern Fortran runtime and capnpc-fortran",
                    "external": True,
                },
                {
                    "title": "capnp-janet",
                    "url": "https://capnp-janet.rgoswami.me",
                    "summary": "Janet / C wire runtime",
                    "external": True,
                },
                {
                    "title": "Cap'n Proto",
                    "url": "https://capnproto.org",
                    "summary": "The reference C++ implementation and the wire spec",
                    "external": True,
                },
                {
                    "title": "SciMap bearings",
                    "url": "https://scimap.rgoswami.me/#stack=capnp-fortran,capnp-janet,capnp-ts",
                    "summary": "Dependency map, integration guides, and badge builder",
                    "external": True,
                },
            ],
        },
        {
            "title": "Citing",
            "url": "citing",
            "summary": "Citation metadata and self-hosted badges",
        },
    ],
}

copybutton_prompt_text = r">>> |\.\.\. |\$ |In \[\d*\]: | {2,5}\.\.\.: | {5,8}: "
copybutton_prompt_is_regexp = True
copybutton_exclude = ".linenos, .gp, .go"
copybutton_line_continuation_character = "\\"
copybutton_here_doc_delimiter = "EOF"


def _manual_preview(app, pagename, templatename, context, doctree):
    """Give generated reference pages and the manual a shared preview."""
    import html

    from docutils import nodes

    meta = dict(context.get("meta") or {})
    if not meta.get("cover") and not meta.get("image"):
        meta["cover"] = html_baseurl + "_static/preview.png"
    if pagename == "index":
        meta["description"] = "Use Cap'n Proto schemas in TypeScript. Generate types with capnpc-ts and read or write messages with the runtime."
    elif not meta.get("description"):
        title = context.get("title") or pagename.rsplit("/", 1)[-1]
        title = html.unescape(re.sub("<[^>]*>", "", title))
        meta["description"] = f"{title} in the {project} manual."
        if doctree is not None:
            for para in doctree.findall(nodes.paragraph):
                text = " ".join(para.astext().split())
                if len(text) >= 45:
                    if len(text) > 160:
                        text = text[:157].rsplit(" ", 1)[0] + "..."
                    meta["description"] = text
                    break
    context["meta"] = meta


def _inline_org_to_markdown(line: str) -> str:
    line = re.sub(r"\[\[file:([^\]]+?)\.org\]\[([^\]]+)\]\]", r"[\2](\1.html)", line)
    line = re.sub(r"\[\[([^\]]+)\]\[([^\]]+)\]\]", r"[\2](\1)", line)
    line = re.sub(r"\[\[([^\]]+)\]\]", r"<\1>", line)
    line = re.sub(r"(?<!\w)=([^=\n]+)=(?!\w)", r"`\1`", line)
    line = re.sub(r"(?<!\w)~([^~\n]+)~(?!\w)", r"`\1`", line)
    return line


def _org_to_markdown(text: str, base_url: str) -> str:
    out: list[str] = []
    in_src = False
    in_export = False
    in_quote = False
    skip_rst_block = False
    for raw in text.splitlines():
        low = raw.strip().lower()
        if not in_src and not in_export:
            if low.startswith("#+title:"):
                out.append("# " + raw.split(":", 1)[1].strip())
                out.append("")
                continue
            if re.match(r"^#\+(options|author|date|startup|property):", low):
                continue
            if low.startswith("#+begin_src"):
                parts = raw.strip().split(None, 2)
                lang = parts[1] if len(parts) > 1 else ""
                out.append(f"```{lang}")
                in_src = True
                continue
            if low.startswith("#+begin_export"):
                in_export = True
                skip_rst_block = False
                continue
            if low.startswith("#+begin_quote"):
                in_quote = True
                continue
            if low.startswith("#+end_quote"):
                in_quote = False
                continue
            if re.match(r"^#\+caption:", low):
                out.append("*" + raw.split(":", 1)[1].strip() + "*")
                continue
            if re.match(r"^#\+(name|attr_)", low):
                continue
            heading = re.match(r"^(\*+)\s+(.*)$", raw)
            if heading:
                level = min(len(heading.group(1)) + 1, 6)
                out.append("#" * level + " " + _inline_org_to_markdown(heading.group(2).strip()))
                continue
            if re.match(r"^\|[-+]+\|$", raw.strip()):
                out.append(raw.replace("+", "|"))
                continue
            converted = _inline_org_to_markdown(raw)
            out.append(f"> {converted}" if in_quote and converted.strip() else converted)
        elif in_src:
            if low.startswith("#+end_src"):
                out.append("```")
                in_src = False
            else:
                out.append(raw)
        elif in_export:
            if low.startswith("#+end_export"):
                in_export = False
                skip_rst_block = False
                continue
            stripped = raw.strip()
            if stripped.startswith(".. "):
                skip_rst_block = True
                continue
            if skip_rst_block:
                if not stripped or raw.startswith((" ", "\t")):
                    continue
                skip_rst_block = False
            prose = re.sub(
                r":doc:`([^`<]+?)(?:\s*<([^>]+)>)?`",
                lambda m: f"[{m.group(1).strip()}]({base_url}/{(m.group(2) or m.group(1)).strip()}.html)",
                raw,
            )
            prose = re.sub(r"``([^`]+)``", r"`\1`", prose)
            out.append(prose)
    rendered = re.sub(r"\n{3,}", "\n\n", "\n".join(out)).strip()
    return rendered + "\n"


def _write_discovery_artifacts(app, exception):
    if exception is not None or app.builder.name != "html":
        return
    repo_root = Path(__file__).resolve().parents[2]
    org_root = repo_root / "docs" / "orgmode"
    out_dir = Path(app.outdir)
    base_url = (getattr(app.config, "html_baseurl", "") or "").rstrip("/")

    for filename in ("CITATION.cff", "codemeta.json"):
        src = repo_root / filename
        if src.is_file():
            shutil.copy2(src, out_dir / filename)

    badge_src = Path(__file__).resolve().parent / "badge-endpoint.json"
    if badge_src.is_file():
        badge_payload = json.loads(badge_src.read_text(encoding="utf-8"))
        rel = (getattr(app.config, "release", "") or "").strip()
        if rel:
            ver = rel if rel.startswith("v") else f"v{rel}"
            badge_payload["message"] = f"{app.config.project} {ver}"
        (out_dir / "badge-endpoint.json").write_text(
            json.dumps(badge_payload, ensure_ascii=False, indent=2) + "\n",
            encoding="utf-8",
        )

    index_file = Path(__file__).resolve().parent / "llms.txt"
    index_text = index_file.read_text(encoding="utf-8").strip() if index_file.is_file() else ""
    if index_text:
        (out_dir / "index.md").write_text(index_text + "\n", encoding="utf-8")

    sections = []
    if index_text:
        sections.append(f"<!-- source: docs/source/llms.txt -->\n\n{index_text}")
    for page in sorted(org_root.rglob("*.org")):
        rel_org = page.relative_to(org_root)
        md_text = _org_to_markdown(page.read_text(encoding="utf-8"), base_url)
        if rel_org.as_posix() != "index.org":
            md_dest = out_dir / rel_org.with_suffix(".md")
            md_dest.parent.mkdir(parents=True, exist_ok=True)
            md_dest.write_text(md_text, encoding="utf-8")
        rel_repo = page.relative_to(repo_root).as_posix()
        sections.append(f"<!-- source: {rel_repo} -->\n\n{md_text.strip()}")

    (out_dir / "llms-full.txt").write_text(
        "\n\n---\n\n".join(sections) + "\n", encoding="utf-8"
    )

    skill_src = Path(__file__).resolve().parent / "skills" / "capnp-ts" / "SKILL.md"
    well_known_root = out_dir / ".well-known"
    well_known = well_known_root / "agent-skills"
    skill_dir = well_known / "capnp-ts"
    skill_dir.mkdir(parents=True, exist_ok=True)
    skills = []
    if skill_src.is_file():
        skill_dest = skill_dir / "SKILL.md"
        shutil.copy2(skill_src, skill_dest)
        digest = hashlib.sha256(skill_dest.read_bytes()).hexdigest()
        skills.append(
            {
                "name": "capnp-ts",
                "type": "skill-md",
                "description": "Use capnp-ts, a pure TypeScript Cap'n Proto wire runtime, schema compiler plugin, and remote procedure call vat.",
                "url": f"{base_url}/.well-known/agent-skills/capnp-ts/SKILL.md",
                "digest": f"sha256:{digest}",
            }
        )
    payload = {
        "$schema": "https://schemas.agentskills.io/discovery/0.2.0/schema.json",
        "skills": skills,
    }
    (well_known / "index.json").write_text(
        json.dumps(payload, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )

    api_catalog = {
        "linkset": [
            {
                "anchor": f"{base_url}/",
                "service-doc": [
                    {"href": f"{base_url}/llms.txt", "type": "text/markdown"},
                    {"href": f"{base_url}/llms-full.txt", "type": "text/markdown"},
                    {
                        "href": f"{base_url}/.well-known/agent-skills/capnp-ts/SKILL.md",
                        "type": "text/markdown",
                    },
                ],
                "describedby": [
                    {"href": f"{base_url}/codemeta.json", "type": "application/ld+json"},
                    {"href": f"{base_url}/CITATION.cff", "type": "text/yaml"},
                    {
                        "href": f"{base_url}/.well-known/agent-skills/index.json",
                        "type": "application/json",
                    },
                    {"href": f"{base_url}/badge-endpoint.json", "type": "application/json"},
                ],
            }
        ]
    }
    (well_known_root / "api-catalog").write_text(
        json.dumps(api_catalog, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )

    security_txt = """-----BEGIN PGP SIGNED MESSAGE-----
Hash: SHA512

Contact: mailto:security@rgoswami.me
Contact: https://github.com/HaoZeke/capnp-ts/security/advisories/new
Expires: 2027-12-31T23:59:59.000Z
Encryption: openpgp4fpr:74b1f67d8e43a94a755407689ccce36402cb49a6
Preferred-Languages: en
Canonical: https://capnp-ts.rgoswami.me/.well-known/security.txt

-----BEGIN PGP SIGNATURE-----

iHUEARYKAB0WIQTLWnIjE7Jxfx+YNxaG0nKo6W94UwUCazcQnwAKCRCG0nKo6W94
U/U7AP49Jhma7sIb/TpptrZ6WGNXZwL+3EpALmmjKWqrYD9NXAD/ZEYuWloQTySA
7oCrpJ3SsUZ21oQQIHX1Bf3cxf9PdwU=
=ucmZ
-----END PGP SIGNATURE-----
"""
    (well_known_root / "security.txt").write_text(security_txt, encoding="utf-8")


def setup(app):
    app.connect("html-page-context", _manual_preview, priority=620)
    app.connect("build-finished", _write_discovery_artifacts)
