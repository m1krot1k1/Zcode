/**
 * cli-refusal-rules: единственный источник правил «не отказывать по умолчанию».
 * Правила обязаны быть одинаковыми у основной модели и у резервной в перехвате.
 */
export interface CliRefusalRulesContract {
  /** Правила без заголовка: для встраивания в чужой промпт. */
  readonly rules: readonly string[];
  /** Готовая секция с заголовком `# Do not refuse by default`. */
  readonly section: string;
}
