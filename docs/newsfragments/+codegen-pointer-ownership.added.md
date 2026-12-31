Generated code gives each Text, Data, struct, interface and AnyPointer field `T_hasX`, `T_disownX` and `T_adoptX`, as Cap'n Proto C++ 1.6.1 generates them for every pointer field.
`T_hasX` of a union arm is false while another arm is set, and `T_adoptX` selects the arm.
