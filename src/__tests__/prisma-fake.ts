/**
 * Small stand-ins for Prisma queries, so router tests exercise the real filters and
 * field lists instead of echoing whatever a mock was given: a query answers only with
 * rows that match every `where` condition, and only with the fields that `select`,
 * `include` and `omit` would return.
 */

type Row = Record<string, unknown>;
type Where = Record<string, unknown>;
type QueryArgs = {
  where?: Where;
  select?: Record<string, unknown>;
  include?: Record<string, unknown>;
  omit?: Record<string, boolean>;
  skip?: number;
  take?: number;
};

const OPERATORS = new Set(['equals', 'in', 'not', 'lt', 'lte', 'gt', 'gte', 'some']);

function isPlainObject(value: unknown): value is Row {
  return (
    typeof value === 'object' && value !== null && !Array.isArray(value) && !(value instanceof Date)
  );
}

function comparable(value: unknown) {
  return value instanceof Date ? value.getTime() : value;
}

function matchesCondition(value: unknown, condition: unknown): boolean {
  if (!isPlainObject(condition)) return comparable(value) === comparable(condition);

  const operators = Object.keys(condition);
  if (operators.length === 0 || !operators.every((key) => OPERATORS.has(key))) {
    // A filter on a related row, such as `listing: { userId }`.
    return isPlainObject(value) && matchesWhere(value, condition);
  }
  const actual = comparable(value) as number;
  return operators.every((operator) => {
    const expected = condition[operator];
    switch (operator) {
      case 'equals':
        return matchesCondition(value, expected);
      case 'in':
        return (expected as unknown[]).some((item) => matchesCondition(value, item));
      case 'not':
        return !matchesCondition(value, expected);
      case 'lt':
        return actual < (comparable(expected) as number);
      case 'lte':
        return actual <= (comparable(expected) as number);
      case 'gt':
        return actual > (comparable(expected) as number);
      case 'gte':
        return actual >= (comparable(expected) as number);
      case 'some':
        return Array.isArray(value) && value.some((item) => matchesWhere(item, expected as Where));
      default:
        return false;
    }
  });
}

/** Whether a row matches every condition of a Prisma `where`, as the database would decide. */
export function matchesWhere(row: Row, where: Where = {}): boolean {
  return Object.entries(where).every(([key, condition]) => {
    if (condition === undefined) return true;
    if (key === 'AND')
      return ([] as Where[]).concat(condition as Where).every((w) => matchesWhere(row, w));
    if (key === 'OR') return (condition as Where[]).some((w) => matchesWhere(row, w));
    if (key === 'NOT')
      return !([] as Where[]).concat(condition as Where).some((w) => matchesWhere(row, w));
    return matchesCondition(row[key], condition);
  });
}

function projectRelation(value: unknown, args: unknown): unknown {
  if (args === true || !isPlainObject(args)) return value;
  if (Array.isArray(value)) {
    const queryArgs = args as QueryArgs;
    const rows = value.filter(
      (item) => !queryArgs.where || matchesWhere(item as Row, queryArgs.where),
    );
    const limitedRows =
      queryArgs.take === undefined ? rows : rows.slice(0, queryArgs.take);
    return limitedRows.map((item) => projectRow(item as Row, args));
  }
  return isPlainObject(value) ? projectRow(value, args) : value;
}

/**
 * The fields a query returns. With `select`, only the selected ones. Otherwise every
 * field of the stored row (columns, and any related rows it holds) minus `omit`.
 */
export function projectRow(row: Row, args: QueryArgs = {}): Row {
  if (args.select) {
    const picked: Row = {};
    for (const [key, spec] of Object.entries(args.select)) {
      if (spec && key in row) picked[key] = projectRelation(row[key], spec);
    }
    return picked;
  }
  const projected: Row = { ...row };
  for (const [key, omitted] of Object.entries(args.omit ?? {})) {
    if (omitted) delete projected[key];
  }
  for (const [key, spec] of Object.entries(args.include ?? {})) {
    if (key in projected) projected[key] = projectRelation(projected[key], spec);
  }
  return projected;
}

/** Answer `findFirst`/`findUnique` like the database: the first row matching every condition. */
export function rowsMatching(rows: Row[]) {
  return async (args: QueryArgs = {}) => {
    const row = rows.find((candidate) => matchesWhere(candidate, args.where));
    return row ? projectRow(row, args) : null;
  };
}

/** Answer `findMany` like the database, including `skip` and `take`. */
export function allRowsMatching(rows: Row[]) {
  return async (args: QueryArgs = {}) => {
    const start = args.skip ?? 0;
    const end = args.take === undefined ? undefined : start + args.take;
    return rows
      .filter((row) => matchesWhere(row, args.where))
      .slice(start, end)
      .map((row) => projectRow(row, args));
  };
}

/** Answer `count` like the database. */
export function countMatching(rows: Row[]) {
  return async (args: { where?: Where } = {}) =>
    rows.filter((row) => matchesWhere(row, args.where)).length;
}
