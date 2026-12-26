import { AppError } from '../utils/AppError.js';

function formatZodIssues(issues) {
  return issues.map((issue) => ({
    field: issue.path.length > 0 ? issue.path.join('.') : 'root',
    message: issue.message,
  }));
}

export function validate(schemas = {}) {
  return (req, _res, next) => {
    const errors = [];
    const validated = {};

    for (const target of ['params', 'query', 'body']) {
      const schema = schemas[target];
      if (!schema) continue;

      const parsed = schema.safeParse(req[target]);
      if (!parsed.success) {
        for (const issue of formatZodIssues(parsed.error.issues)) {
          errors.push({ location: target, ...issue });
        }
      } else {
        validated[target] = parsed.data;
        if (target !== 'query') {
          req[target] = parsed.data;
        }
      }
    }

    if (errors.length > 0) {
      return next(AppError.validation(errors));
    }

    req.validated = validated;
    return next();
  };
}
