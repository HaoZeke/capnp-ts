A loop over an element reader of a generated module, such as
`AddressBook_getPeopleAt(book, i)`, no longer runs into the traversal limit on a
long list. Every call used to count the words of the whole list again, so the
address book of the examples ended with `TRAVERSAL` at about 1300 people. A
reader now holds on to a list that it has followed. The generated modules stay
the same.
