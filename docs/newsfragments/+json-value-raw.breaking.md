With `$Json` annotations (`encodeJson`, `decodeJson`, `JsonCodec.handleByAnnotation`, `capnp-ts convert` and `capnp-ts eval`), a field, list element or root of the `json.capnp` type `Value` is now written as the JSON it holds and read back from raw JSON, as Cap'n Proto C++ 1.6.1 does.
A `Value` holding an array of 123 and "hello" is written as `[123, "hello"]` instead of `{"array": [{"number": 123}, {"string": "hello"}]}`.
Raw JSON in such a field used to fail with `expected JSON object`, and the old form now decodes as a JSON object with the member `array`.
`call` is written as `name(args)`, `raw` text as is, and a number as kj prints a double, so NaN and the infinities are written as `nan`, `inf` and `-inf`.
`$Json.flatten`, `$Json.base64` and `$Json.hex` on a `Value` field are refused, as in C++.
A `JsonCodec` without `handleByAnnotation` keeps the plain struct form.
`JSON_VALUE_TYPE_ID` is the type id of `Value`, and a parsed JSON object member keeps its name bytes in `nameBytes`.
