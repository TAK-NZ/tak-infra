/**
 * The index files of one version folder: product.inf (plain text) and product.infz (a ZIP holding it). ATAK asks for
 * product.infz; product.inf is there for a person to read.
 */
import { ProductEntry, buildProductInf, buildProductInfz } from './product-inf';

export function indexFiles(prefix: string, entries: ProductEntry[]): Map<string, Buffer> {
  return new Map([
    [`${prefix}product.inf`, Buffer.from(buildProductInf(entries), 'utf8')],
    [`${prefix}product.infz`, buildProductInfz(entries)],
  ]);
}
