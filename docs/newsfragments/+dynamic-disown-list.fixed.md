`DynamicStruct.Builder.disown` and `DynamicList.Builder.disown` now open a list field or element for writing before they disown it, as Cap'n Proto C++ 1.6.1 does.
A struct or capability pointer in a list field now throws `KIND` at `disown` and stays in place.
An older struct list is upgraded to the schema's struct size first.
A null list field with a default value disowns a copy of the default.
