/**
 * The index files of one version folder: product.inf (plain text) and product.infz (a ZIP holding it and the icons). ATAK
 * asks for product.infz and reads the icons from it; product.inf is there for a person to read.
 */
import { ProductEntry, buildProductInf, buildProductInfz, keepAvailableIcons } from './product-inf';

export function indexFiles(prefix: string, entries: ProductEntry[], icons: Map<string, Buffer> = new Map()): Map<string, Buffer> {
  return new Map([
    [`${prefix}product.inf`, Buffer.from(buildProductInf(keepAvailableIcons(entries, icons)), 'utf8')],
    [`${prefix}product.infz`, buildProductInfz(entries, icons)],
  ]);
}
