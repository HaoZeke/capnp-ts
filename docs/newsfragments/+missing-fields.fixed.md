A struct reader treats a negative offset or pointer index like one past the end
of the struct, and returns the default. It used to read what lies in front of
the section.
