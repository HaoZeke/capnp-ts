@0x80009a1c2be3f4d1;

# Consts named with each word that a strict mode module cannot declare. The
# module the earlier capnpc-ts generated for it does not parse.

struct Inner { x @0 :UInt32; }
annotation tag(*) :UInt32;

const new :Text = "fresh" $tag(1);
const default :Data = 0x"0102";
const with :Inner = (x = 5);
const void :Void = void;
const arguments :UInt32 = 0;
const await :UInt32 = 1;
const break :UInt32 = 2;
const case :UInt32 = 3;
const catch :UInt32 = 4;
const class :UInt32 = 5;
const const :UInt32 = 6;
const continue :UInt32 = 7;
const debugger :UInt32 = 8;
const delete :UInt32 = 9;
const do :UInt32 = 10;
const else :UInt32 = 11;
const enum :UInt32 = 12;
const eval :UInt32 = 13;
const export :UInt32 = 14;
const extends :UInt32 = 15;
const false :UInt32 = 16;
const finally :UInt32 = 17;
const for :UInt32 = 18;
const function :UInt32 = 19;
const if :UInt32 = 20;
const implements :UInt32 = 21;
const import :UInt32 = 22;
const in :UInt32 = 23;
const instanceof :UInt32 = 24;
const interface :UInt32 = 25;
const let :UInt32 = 26;
const null :UInt32 = 27;
const package :UInt32 = 28;
const private :UInt32 = 29;
const protected :UInt32 = 30;
const public :UInt32 = 31;
const return :UInt32 = 32;
const static :UInt32 = 33;
const super :UInt32 = 34;
const switch :UInt32 = 35;
const this :UInt32 = 36;
const throw :UInt32 = 37;
const true :UInt32 = 38;
const try :UInt32 = 39;
const typeof :UInt32 = 40;
const var :UInt32 = 41;
const while :UInt32 = 42;
const yield :UInt32 = 43;
