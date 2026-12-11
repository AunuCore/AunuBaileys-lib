// fix316-b-queue.test.mjs — 3.0.16 queue regression suite entry point.
// The facets live in four scoped files (messages, socket, newsletter,
// recv) to keep their rigs independent; importing them here registers
// every test with the runner.
import './fix316-b1-messages.test.mjs'
import './fix316-b2-socket.test.mjs'
import './fix316-b3-newsletter.test.mjs'
import './fix316-b4-recv.test.mjs'
import './fix316-b5-native.test.mjs'
