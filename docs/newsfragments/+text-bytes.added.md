`Ptr.getTextBytes`, `Ptr.listGetTextBytes` and `ListBuilder.getTextBytes` return the bytes of a Text value without the NUL and without decoding, as C++ `Text::Reader` holds them.
Generated code adds `T_getXBytes` for each Text field, `T_getXAtBytes` for each `List(Text)` field and `NAME_BYTES` for each Text const, with the bytes of the schema even where they are not valid UTF-8.
Generated Text setters take a string or a `Uint8Array`.
The string getters still decode with U+FFFD for invalid sequences.
