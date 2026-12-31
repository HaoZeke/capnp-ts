`Message.fromFlat` reports a segment that runs past the end of the input with the Cap'n Proto C++ 1.6.1 text, for example `expected array.size() - offset >= segmentSize [1 >= 100]; Message ends prematurely in first segment.`
The numbers are the words left after the segment table and earlier segments, and the size of the segment.
Cap'n Proto 1.4.0 printed the input size and the end offset instead (`[2 >= 101]`).
Which inputs are rejected is unchanged.
