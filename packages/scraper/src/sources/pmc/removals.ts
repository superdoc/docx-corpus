export const versionOfKey = (itemKey: string): string => itemKey.slice(0, itemKey.indexOf("/"));

export const reasonOf = (date: string): string =>
  `removed from the PMC bucket: its article version is not in the ${date} inventory`;
