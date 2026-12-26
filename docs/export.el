;; -*- lexical-binding: t; -*-
;; Batch export org-mode files to RST for Sphinx.
;; Usage (repo root): emacs --batch -l docs/export.el
;; Org under docs/orgmode/ is the source. RST under docs/source/ is generated.

;; ox-rst 20250428.534 calls Org 9.7 names. Emacs 29.3 ships Org 9.6.15,
;; and that Org does not define them. The names it still has are the
;; ones Org 9.7 renamed.
(require 'org)
(require 'org-element)
(require 'ox)
(when (version< (org-version) "9.7")
  (unless (fboundp 'org-element-type-p)
    (defun org-element-type-p (node types)
      "Return non-nil when NODE's type is TYPES.
TYPES is a symbol or a list of symbols."
      (memq (org-element-type node)
            (if (listp types) types (list types)))))
  (unless (fboundp 'org-element-parent)
    (defalias 'org-element-parent #'org-export-get-parent))
  (unless (fboundp 'org-element-parent-element)
    (defalias 'org-element-parent-element #'org-export-get-parent-element))
  (unless (fboundp 'org-element-begin)
    (defun org-element-begin (node)
      "Return the :begin position of NODE."
      (org-element-property :begin node)))
  (unless (fboundp 'org-element-extract)
    (defalias 'org-element-extract #'org-element-extract-element))
  ;; Org 9.6 takes a list of types. ox-rst passes one symbol.
  (defun capnp-ts-org96-lineage (orig datum &optional types &rest rest)
    "Pass a list of types into Org 9.6 `org-element-lineage'."
    (when (symbolp types)
      (setq types (list types)))
    (apply orig datum types rest))
  (advice-add 'org-element-lineage :around #'capnp-ts-org96-lineage))

(require 'package)
;; An ox-rst.elc compiled by Org 9.6.15 warns "Org version mismatch" on
;; Org 9.8 and then hands an org-element-deferred vector to a string
;; function. Keep one compiled copy per Emacs and Org release.
(setq package-user-dir
      (expand-file-name
       (format "capnp-ts-ox-rst/%s-%s" emacs-version (org-release))
       (expand-file-name "emacs" (or (getenv "XDG_CACHE_HOME") "~/.cache"))))
(add-to-list 'package-archives '("melpa" . "https://melpa.org/packages/") t)
(package-initialize)

(unless (package-installed-p 'ox-rst)
  (package-refresh-contents)
  (package-install 'ox-rst))

(require 'ox-rst)
(require 'ox-publish)

(setq org-export-with-section-numbers nil)
(setq org-export-with-toc nil)
(setq org-export-with-author nil)
(setq org-export-with-timestamps nil)
(setq org-export-with-sub-superscripts nil)
(setq org-rst-headline-underline ?-)

(defun capnp-ts-manual-link (text backend _info)
  "Open the rendered chapter for each relative Org link in an RST export."
  (if (eq backend 'rst)
      (replace-regexp-in-string
       "<\\([[:alnum:]_./-]+\\)\\.rst\\(#[^>]+\\)?>" "<\\1.html\\2>" text)
    text))

(add-to-list 'org-export-filter-link-functions #'capnp-ts-manual-link)

(setq org-publish-project-alist
      '(("capnp-ts-rst"
         :base-directory "./docs/orgmode/"
         :base-extension "org"
         :publishing-directory "./docs/source/"
         :publishing-function org-rst-publish-to-rst
         :recursive t
         :headline-levels 6
         :with-toc nil
         :section-numbers nil
         :with-author nil)))

(org-publish "capnp-ts-rst" t)
