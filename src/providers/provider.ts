export type ProviderError = {
  status: number;
  message: string;
  code?: string;
};

type Route = {
  name: string;
  path: string;
  upstreamPath: string;
  responseType?: "json" | "sse";
};

export type ProviderRoute = Route & ({ method: "POST"; checkBody: (value: unknown) => boolean } | { method: "GET" });

export type Provider = {
  id: string;
  origin: string;
  gatewayAuth: "x-gateway-token" | "bearer" | "gemini";
  routes: ProviderRoute[];
  matchRoute?: (url: URL) => ProviderRoute | undefined;
  validateRequest: (req: Request) => ProviderError | undefined;
  prepareRequest: (req: Request, signal: AbortSignal) => Promise<Headers | ProviderError>;
  buildResponseHeaders: (response: Response) => Headers;
};
