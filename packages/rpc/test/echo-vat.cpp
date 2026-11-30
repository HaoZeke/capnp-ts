#include <capnp/rpc-twoparty.h>
#include <kj/async-io.h>
#include <iostream>

// Two-party vat, null bootstrap. Prints the listen port and answers until killed.
int main() {
  kj::AsyncIoContext io = kj::setupAsyncIo();
  auto addr = io.provider->getNetwork().parseAddress("127.0.0.1", 0).wait(io.waitScope);
  auto listener = addr->listen();
  std::cout << listener->getPort() << std::endl;
  capnp::TwoPartyServer server(capnp::Capability::Client(nullptr));
  server.listen(*listener).wait(io.waitScope);
}
