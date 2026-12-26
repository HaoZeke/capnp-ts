The manual export runs on Emacs 29.3.
That Emacs ships Org 9.6.15, which does not define `org-element-parent-element`.
`docs/export.el` supplies the Org 9.7 names that this Org is missing, and it compiles `ox-rst` with the Org that is running.
