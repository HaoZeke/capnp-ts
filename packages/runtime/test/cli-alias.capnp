@0xc4b1e2f3a4d5e6f7;

struct Box(T) {
  value @0 :T;
  struct Inner {
    label @0 :Text;
  }
  using Self = Box(T);
}

struct Holder {
  struct Deep {
    n @0 :UInt32;
  }
  using DeepAlias = Deep;
  using Box.Inner;
}

using BoxText = Box(Text);
using BoxList = Box(List(UInt8));
using DeepRoot = Holder.DeepAlias;
using Chain = BoxText;
