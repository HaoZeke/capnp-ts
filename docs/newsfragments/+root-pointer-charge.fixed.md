Reading the root charges the root pointer word and the root struct as 2 separate 1 word reads, as Cap'n Proto C++ 1.6.1 does.
With 1 word of traversal budget left a root read now fails with nothing deducted after the first word, instead of failing on a single 2 word charge and keeping the word.
