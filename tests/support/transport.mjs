export function createMockTransport(network) {
  return async function transport({ method, path, body, context, signal }) {
    signal?.throwIfAborted();

    const result = await network.api(method, path, body, context);

    signal?.throwIfAborted();

    return { ...result, correlationId: context.correlationId };
  };
}
