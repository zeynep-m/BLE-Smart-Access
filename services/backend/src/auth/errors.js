// Error codes and HTTP statuses from the SW-T4 contract (components/schemas/Error).
export class ApiError extends Error {
  constructor(status, code, message, { details, headers } = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
    this.headers = headers;
  }
}

export const invalidCredentials = () =>
  new ApiError(401, "INVALID_CREDENTIALS", "Email or password is wrong");

export const tokenInvalid = (message = "Token is invalid") =>
  new ApiError(401, "TOKEN_INVALID", message, {
    headers: { "www-authenticate": 'Bearer error="invalid_token"' },
  });

export const tokenExpired = () =>
  new ApiError(401, "TOKEN_EXPIRED", "Token has expired", {
    headers: { "www-authenticate": 'Bearer error="invalid_token", error_description="expired"' },
  });

export const forbidden = (message = "Not allowed for this role") =>
  new ApiError(403, "FORBIDDEN", message);

export const validationFailed = (details) =>
  new ApiError(400, "VALIDATION_FAILED", "Request body is invalid", { details });

export const notFound = (message = "Resource does not exist") => new ApiError(404, "NOT_FOUND", message);

export const conflict = (message) => new ApiError(409, "CONFLICT", message);
