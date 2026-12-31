Reading the root charges the root pointer word and the root struct as 2 separate 1 word reads, as Cap'n Proto C++ 1.6.1 does.
With 1 word of traversal budget left, a root read now deducts that word and then fails, leaving 0, where it failed on a single 2 word charge and kept the word.
