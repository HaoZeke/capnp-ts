/*
 * The C side of interop/c_twin.ts: builds messages with c-capnproto and reads
 * messages with it. Commands come from stdin, one per line.
 *
 *   m WORDS                           start a message. Every segment holds at
 *                                     least WORDS words. 0 keeps the allocator
 *                                     of capn_init_malloc
 *   s ID PARENT SLOT DWORDS PWORDS    struct
 *   c ID PARENT SLOT N DWORDS PWORDS  capn_new_struct_list. The elements get
 *                                     the numbers ID + 1 to ID + N
 *   g ID PARENT SLOT N DWORDS PWORDS  capn_new_list for the same sizes. It
 *                                     writes a list of integers when an element
 *                                     is one word without pointers
 *   p ID PARENT SLOT N                list of N pointers
 *   l ID PARENT SLOT ELEMSIZE N       list of void (0), bits (1) or integers
 *                                     (2 to 5, for 1 to 8 bytes)
 *   t PARENT SLOT HEX                 text
 *   d PARENT SLOT HEX                 data
 *   w ID OFFSET BYTES VALUE           integer in the data section of a struct
 *   b ID OFFSET VALUE                 bit in the data section of a struct
 *   e ID INDEX VALUE                  element of a list of bits or integers
 *   .                                 end of the message. Prints the framed,
 *                                     the packed and the canonical bytes in hex
 *
 *   r HEX                             read framed bytes and print the content
 *   u HEX                             read packed bytes and print the content
 *
 * PARENT -1 is the root pointer, and an empty HEX is written as "-". Every
 * answer is one line. An error is reported on stderr and ends the program with
 * status 1.
 */
#include <capnp_c.h>
#include <stdarg.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define MAX_OBJECTS 4096
#define MAX_BYTES (1 << 20)

static struct capn message;
static int building;
static size_t segment_words;
static capn_ptr objects[MAX_OBJECTS];
static _Alignas(8) uint8_t bytes[MAX_BYTES];
static _Alignas(8) uint8_t output[MAX_BYTES];
static unsigned long line_number;

static void fail(const char *format, ...)
{
	va_list args;

	fprintf(stderr, "c_twin: line %lu: ", line_number);
	va_start(args, format);
	vfprintf(stderr, format, args);
	va_end(args);
	fputc('\n', stderr);
	exit(1);
}

/* Segments of a chosen size, so that far pointers appear in small messages. */
static struct capn_segment *create_segment(void *user, uint32_t id, int size)
{
	size_t capacity = segment_words * 8;
	struct capn_segment *segment;

	(void) user;
	(void) id;
	if (capacity < (size_t) size)
		capacity = (size_t) size;
	segment = calloc(1, sizeof *segment + capacity);
	if (!segment)
		return NULL;
	segment->data = (char *) (segment + 1);
	segment->cap = capacity;
	segment->user = segment;
	return segment;
}

static char *next_word(char **rest)
{
	char *word = strtok_r(NULL, " \n", rest);

	if (!word)
		fail("a value is missing");
	return word;
}

static long next_number(char **rest)
{
	char *end;
	char *word = next_word(rest);
	long value = strtol(word, &end, 10);

	if (*end)
		fail("not a number: %s", word);
	return value;
}

static uint64_t next_value(char **rest)
{
	char *end;
	char *word = next_word(rest);
	unsigned long long value = strtoull(word, &end, 10);

	if (*end)
		fail("not a number: %s", word);
	return value;
}

static int nibble(char c)
{
	if (c >= '0' && c <= '9')
		return c - '0';
	if (c >= 'a' && c <= 'f')
		return c - 'a' + 10;
	fail("not a hex digit: %c", c);
	return 0;
}

/* Decode the next word into `bytes` and return the number of bytes. */
static size_t next_bytes(char **rest)
{
	char *word = next_word(rest);
	size_t i, length;

	if (strcmp(word, "-") == 0)
		return 0;
	length = strlen(word);
	if (length % 2 != 0 || length / 2 > sizeof bytes)
		fail("a hex string of %zu digits", length);
	for (i = 0; i < length / 2; i++)
		bytes[i] = (uint8_t) (nibble(word[2 * i]) << 4 | nibble(word[2 * i + 1]));
	return length / 2;
}

static void print_bytes(const uint8_t *from, size_t length)
{
	size_t i;

	for (i = 0; i < length; i++)
		printf("%02x", from[i]);
}

static capn_ptr *object(long id)
{
	if (id < 0 || id >= MAX_OBJECTS)
		fail("object %ld", id);
	return &objects[id];
}

static capn_ptr parent_of(long id)
{
	return id < 0 ? capn_root(&message) : *object(id);
}

/* The segment that an object is asked from. Callers of c-capnproto pass the
 * segment of the root to every capn_new function. */
static struct capn_segment *segment(void)
{
	return capn_root(&message).seg;
}

static void put(capn_ptr parent, long slot, capn_ptr child)
{
	if (child.type == CAPN_NULL)
		fail("the object was not created");
	if (capn_setp(parent, (int) slot, child) != 0)
		fail("capn_setp at slot %ld", slot);
}

static void begin(char **rest)
{
	if (building)
		fail("the message before this one has no end");
	segment_words = (size_t) next_number(rest);
	memset(objects, 0, sizeof objects);
	capn_init_malloc(&message);
	if (segment_words)
		message.create = create_segment;
	building = 1;
}

static void new_struct(char **rest)
{
	capn_ptr *made = object(next_number(rest));
	capn_ptr parent = parent_of(next_number(rest));
	long slot = next_number(rest);
	long dwords = next_number(rest);
	long pwords = next_number(rest);

	*made = capn_new_struct(segment(), (int) dwords * 8, (int) pwords);
	put(parent, slot, *made);
}

static void new_struct_list(char **rest, int by_size)
{
	long id = next_number(rest);
	capn_ptr parent = parent_of(next_number(rest));
	long slot = next_number(rest);
	long count = next_number(rest);
	long dwords = next_number(rest);
	long pwords = next_number(rest);
	capn_ptr list;
	long i;

	if (by_size)
		list = capn_new_list(segment(), (int) count, (int) dwords * 8, (int) pwords);
	else
		list = capn_new_struct_list(segment(), (int) count, (int) dwords * 8, (int) pwords);
	put(parent, slot, list);
	*object(id) = list;
	for (i = 0; i < count; i++)
		*object(id + 1 + i) = capn_getp(list, (int) i, 0);
}

static void new_pointer_list(char **rest)
{
	capn_ptr *made = object(next_number(rest));
	capn_ptr parent = parent_of(next_number(rest));
	long slot = next_number(rest);

	*made = capn_new_ptr_list(segment(), (int) next_number(rest));
	put(parent, slot, *made);
}

static void new_value_list(char **rest)
{
	capn_ptr *made = object(next_number(rest));
	capn_ptr parent = parent_of(next_number(rest));
	long slot = next_number(rest);
	long element_size = next_number(rest);
	int count = (int) next_number(rest);

	switch (element_size) {
	case 0: *made = capn_new_list(segment(), count, 0, 0); break;
	case 1: *made = capn_new_list1(segment(), count).p; break;
	case 2: *made = capn_new_list8(segment(), count).p; break;
	case 3: *made = capn_new_list16(segment(), count).p; break;
	case 4: *made = capn_new_list32(segment(), count).p; break;
	case 5: *made = capn_new_list64(segment(), count).p; break;
	default: fail("element size %ld", element_size);
	}
	put(parent, slot, *made);
}

static void set_text(char **rest)
{
	capn_ptr parent = parent_of(next_number(rest));
	long slot = next_number(rest);
	capn_text text;

	memset(&text, 0, sizeof text);
	text.len = (int) next_bytes(rest);
	text.str = (const char *) bytes;
	if (capn_set_text(parent, (int) slot, text) != 0)
		fail("capn_set_text at slot %ld", slot);
}

static void set_data(char **rest)
{
	capn_ptr parent = parent_of(next_number(rest));
	long slot = next_number(rest);
	int length = (int) next_bytes(rest);
	capn_list8 list = capn_new_list8(segment(), length);

	if (capn_setv8(list, 0, bytes, length) != length)
		fail("capn_setv8 of %d bytes", length);
	put(parent, slot, list.p);
}

static void set_integer(char **rest)
{
	capn_ptr at = *object(next_number(rest));
	int offset = (int) next_number(rest);
	long size = next_number(rest);
	uint64_t value = next_value(rest);
	int status = -1;

	switch (size) {
	case 1: status = capn_write8(at, offset, (uint8_t) value); break;
	case 2: status = capn_write16(at, offset, (uint16_t) value); break;
	case 4: status = capn_write32(at, offset, (uint32_t) value); break;
	case 8: status = capn_write64(at, offset, value); break;
	default: fail("an integer of %ld bytes", size);
	}
	if (status != 0)
		fail("no room for %ld bytes at offset %d", size, offset);
}

static void set_bit(char **rest)
{
	capn_ptr at = *object(next_number(rest));
	int offset = (int) next_number(rest);

	if (capn_write1(at, offset, (int) next_number(rest)) != 0)
		fail("no room for bit %d", offset);
}

static void set_element(char **rest)
{
	capn_ptr list = *object(next_number(rest));
	int index = (int) next_number(rest);
	uint64_t value = next_value(rest);
	capn_list1 l1 = {list};
	capn_list8 l8 = {list};
	capn_list16 l16 = {list};
	capn_list32 l32 = {list};
	capn_list64 l64 = {list};
	int status = -1;

	if (list.type == CAPN_BIT_LIST) {
		status = capn_set1(l1, index, (int) value);
	} else if (list.type == CAPN_LIST) {
		switch (list.datasz) {
		case 1: status = capn_set8(l8, index, (uint8_t) value); break;
		case 2: status = capn_set16(l16, index, (uint16_t) value); break;
		case 4: status = capn_set32(l32, index, (uint32_t) value); break;
		case 8: status = capn_set64(l64, index, value); break;
		}
	}
	if (status < 0)
		fail("element %d was not set", index);
}

static void finish(void)
{
	struct capn canonical;
	int64_t length;

	if (!building)
		fail("there is no message to end");
	length = capn_write_mem(&message, output, sizeof output, 0);
	if (length <= 0)
		fail("capn_write_mem");
	print_bytes(output, (size_t) length);
	putchar(' ');

	length = capn_write_mem(&message, output, sizeof output, 1);
	if (length <= 0)
		fail("capn_write_mem, packed");
	print_bytes(output, (size_t) length);
	putchar(' ');

	capn_init_malloc(&canonical);
	if (capn_canonicalize(&message, &canonical) != 0)
		fail("capn_canonicalize");
	print_bytes((const uint8_t *) canonical.seglist->data, canonical.seglist->len);
	putchar('\n');
	capn_free(&canonical);
	capn_free(&message);
	building = 0;
}

static void print_pointer(capn_ptr p);

static void print_struct(capn_ptr p)
{
	int i;

	putchar('{');
	for (i = 0; i < (int) p.datasz; i++)
		printf("%02x", capn_read8(p, i));
	for (i = 0; i < (int) p.ptrs; i++) {
		putchar(',');
		print_pointer(capn_getp(p, i, 1));
	}
	putchar('}');
}

/* One element of a list of integers. A list of structs with one field may
 * arrive as such a list, so the element is read as a struct as well. */
static uint64_t element(capn_ptr p, int index)
{
	capn_ptr as_struct = capn_getp(p, index, 0);
	capn_list8 l8 = {p};
	capn_list16 l16 = {p};
	capn_list32 l32 = {p};
	capn_list64 l64 = {p};
	uint64_t value = 0, field = 0;

	switch (p.datasz) {
	case 1:
		value = capn_get8(l8, index);
		field = capn_read8(as_struct, 0);
		break;
	case 2:
		value = capn_get16(l16, index);
		field = capn_read16(as_struct, 0);
		break;
	case 4:
		value = capn_get32(l32, index);
		field = capn_read32(as_struct, 0);
		break;
	case 8:
		value = capn_get64(l64, index);
		field = capn_read64(as_struct, 0);
		break;
	default:
		fail("a list with elements of %d bytes", (int) p.datasz);
	}
	if (value != field)
		fail("element %d is %llu, and %llu as a struct", index,
		     (unsigned long long) value, (unsigned long long) field);
	return value;
}

static void print_list(capn_ptr p)
{
	static const int element_size[] = {0, 2, 3, 0, 4, 0, 0, 0, 5};
	int i;

	if (p.is_composite_list) {
		printf("[7 %d %d %d", p.len, (int) p.datasz / 8, (int) p.ptrs);
		for (i = 0; i < p.len; i++) {
			putchar(' ');
			print_struct(capn_getp(p, i, 0));
		}
	} else if (p.datasz == 0) {
		printf("[0 %d", p.len);
	} else {
		if (p.datasz > 8)
			fail("a list with elements of %d bytes", (int) p.datasz);
		printf("[%d %d", element_size[p.datasz], p.len);
		for (i = 0; i < p.len; i++)
			printf(" %llu", (unsigned long long) element(p, i));
	}
	putchar(']');
}

static void print_pointer(capn_ptr p)
{
	capn_list1 bits = {p};
	int i;

	switch (p.type) {
	case CAPN_NULL:
		putchar('-');
		break;
	case CAPN_STRUCT:
		print_struct(p);
		break;
	case CAPN_LIST:
		print_list(p);
		break;
	case CAPN_BIT_LIST:
		printf("[1 %d", p.len);
		for (i = 0; i < p.len; i++)
			printf(" %d", capn_get1(bits, i));
		putchar(']');
		break;
	case CAPN_PTR_LIST:
		printf("[6 %d", p.len);
		for (i = 0; i < p.len; i++) {
			putchar(' ');
			print_pointer(capn_getp(p, i, 1));
		}
		putchar(']');
		break;
	default:
		fail("a pointer of type %d", (int) p.type);
	}
}

static void read_message(char **rest, int packed)
{
	size_t length = next_bytes(rest);
	struct capn received;

	if (capn_init_mem(&received, bytes, length, packed) != 0)
		fail("capn_init_mem of %zu bytes", length);
	if (capn_validate(&received) != 0)
		fail("capn_validate");
	print_pointer(capn_getp(capn_root(&received), 0, 1));
	putchar('\n');
	if (!capn_ok(&received))
		fail("the message was read with an error");
	capn_free(&received);
}

int main(void)
{
	char *line = NULL;
	size_t room = 0;

	/* After a crash, the number of whole lines tells which answer is missing. */
	setvbuf(stdout, NULL, _IOLBF, BUFSIZ);
	while (getline(&line, &room, stdin) > 0) {
		char *rest = NULL;
		char *command = strtok_r(line, " \n", &rest);

		line_number++;
		if (!command)
			continue;
		if (!building && !strchr("mru", command[0]))
			fail("%s before a message", command);
		switch (command[0]) {
		case 'm': begin(&rest); break;
		case 's': new_struct(&rest); break;
		case 'c': new_struct_list(&rest, 0); break;
		case 'g': new_struct_list(&rest, 1); break;
		case 'p': new_pointer_list(&rest); break;
		case 'l': new_value_list(&rest); break;
		case 't': set_text(&rest); break;
		case 'd': set_data(&rest); break;
		case 'w': set_integer(&rest); break;
		case 'b': set_bit(&rest); break;
		case 'e': set_element(&rest); break;
		case '.': finish(); break;
		case 'r': read_message(&rest, 0); break;
		case 'u': read_message(&rest, 1); break;
		default: fail("unknown command %s", command);
		}
	}
	free(line);
	return 0;
}
