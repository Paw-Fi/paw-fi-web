declare module "virtual:i18n/index" {
  type MessageModule = { default: Record<string, string> };
  export const loaders: Record<
    string,
    () => Promise<{
      default: Record<string, () => Promise<MessageModule>>;
    }>
  >;
  export const coverage: Record<string, string[]>;
  export const routeNamespaces: Record<string, string[]>;
}
