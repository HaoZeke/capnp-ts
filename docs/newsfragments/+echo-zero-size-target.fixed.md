The unimplemented echo now reads a pointer whose offset leaves its segment at the segment end, as Cap'n Proto C++ 1.6.1 `SegmentReader::checkOffset` does.
A message holding a zero-size struct pointer like that is echoed as `Unimplemented` and the connection stays up, where it used to be answered with `Abort` and closed.
