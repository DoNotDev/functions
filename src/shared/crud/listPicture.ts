/**
 * @fileoverview The value of a picture field in a list row.
 * @description A list shows one picture per row: both backends send its thumbnail only.
 *
 * @version 0.1.0
 * @since 0.5.3
 * @author AMBROISE PARK Consulting
 */

/**
 * A picture field of a list: the first picture's thumbnail; any other value as it is.
 *
 * @param value - The field's stored value
 * @param type - The field's type in the entity
 * @returns The thumbnail URL of a picture, else `value`
 *
 * @version 0.1.0
 * @since 0.5.3
 */
export function listPicture(value: unknown, type: string | undefined): unknown {
  const first: unknown = Array.isArray(value) ? value[0] : value;
  // why: only `images` stores pictures as plain URLs; a multiselect is a list of strings too
  if (typeof first === 'string' && type === 'images') return first;
  if (
    typeof first === 'object' &&
    first !== null &&
    'thumbUrl' in first &&
    'fullUrl' in first
  )
    return first.thumbUrl || first.fullUrl || null;
  return value;
}
