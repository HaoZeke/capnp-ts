@0xe3c1a2b4d5f60718;

struct Box(T) {
  val @0 :T;
  struct Nested(U) {
    first @0 :T;
    second @1 :U;
    using Pair = Nested(U);
    using Flip = Nested(T);
  }
  using IntNested = Nested(Text);
  using IntNested2 = IntNested;
}

using TextBox = Box(Text);
using BoxNested = Box(Text).Nested;
using BoxNested2 = BoxNested;
using TextBoxNested = TextBox.IntNested2;

struct Outer(P) {
  struct Mid {
    struct Inner(Q) {
      p @0 :P;
      q @1 :Q;
      struct Leaf {
        p @0 :P;
        q @1 :Q;
      }
      using L = Leaf;
      using Up = Mid.Inner(Text);
    }
    using InnerData = Inner(Data);
    using InnerLeaf = InnerData.L;
  }
  using Deep = Mid.InnerLeaf;
}

using OuterText = Outer(Text);

struct G1(P) {
  struct G2(Q) {
    struct G3(R) {
      p @0 :P;
      q @1 :Q;
      r @2 :R;
      using Self3 = G3(R);
      using Sib = G3(P);
    }
    using Three = G3(Q);
  }
  using Two = G2(P);
  using TwoThree = Two.Three;
}

struct Shadow(T) {
  struct Other {
    o @0 :T;
  }
  struct N(T) {
    a @0 :T;
    using Up = Other;
  }
  using M = N(Data).Up;
}

struct Wrap(U) {
  u @0 :U;
}

struct Holder(T) {
  struct Item {
    x @0 :T;
  }
  using WrapItem = Wrap(Item);
  using WrapListItem = Wrap(List(Item));
  using ItemAlias = Item;
  using WrapItemAlias = Wrap(ItemAlias);
  struct Sub(V) {
    v @0 :V;
    using WrapOuterItem = Wrap(Item);
    using WrapListOuterItem = Wrap(List(Item));
  }
}

using TextHolder = Holder(Text);
