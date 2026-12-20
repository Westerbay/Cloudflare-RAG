export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function modelAnswer(value: unknown): unknown {
  if (!isObject(value)) throw new Error("Invalid generation response");
  let answer: unknown = value.response;
  if (Array.isArray(value.choices)) {
    const choice: unknown = value.choices[0];
    if (!isObject(choice) || choice.finish_reason === "length" || !isObject(choice.message)) {
      throw new Error("Invalid or truncated generation response");
    }
    answer = choice.message.content;
  }
  if (typeof answer === "string") return JSON.parse(answer);
  if (isObject(answer)) return answer;
  throw new Error("Missing generation response");
}
