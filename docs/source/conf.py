"""Settings of the manual. CITATION.cff and meerkat.toml give the rest."""

extensions = ["meerkat.sphinx_site"]

html_theme_options = {"accent_color": "blue"}

meerkat_nav_links = [
    {
        "title": "Cap'n Proto",
        "children": [
            {
                "title": "c-capnproto",
                "url": "https://c-capnproto.rgoswami.me",
                "summary": "Runtime and code generator for C",
                "external": True,
            },
            {
                "title": "capnp-fortran",
                "url": "https://capnp-fortran.rgoswami.me",
                "summary": "Runtime, code generator and calls for Fortran",
                "external": True,
            },
            {
                "title": "capnp-janet",
                "url": "https://capnp-janet.rgoswami.me",
                "summary": "Runtime and code generator for Janet",
                "external": True,
            },
            {
                "title": "Cap'n Proto",
                "url": "https://capnproto.org",
                "summary": "The C++ implementation and the specification",
                "external": True,
            },
        ],
    },
]
