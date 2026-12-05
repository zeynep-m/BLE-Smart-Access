

import os
import random
import re
import time

from google import genai
from google.genai import types

from .functions import Function


class GeminiUnavailableError(RuntimeError):
    """Gemini API gecici olarak kullanilamiyor."""


class GeminiRouter:
    """Gemini ile guvenli fonksiyon secimi."""

    def __init__(self, model="gemini-3.1-flash-lite"):
        api_key = os.getenv("GEMINI_API_KEY")

        if not api_key:
            raise ValueError("GEMINI_API_KEY bulunamadi.")

        self.client = genai.Client(
            api_key=api_key,
            http_options=types.HttpOptions(timeout=20000),
        )
        self.model = model

    @staticmethod
    def _explicit_number(question, words):
        """
        Kullanicinin acikca belirttigi sayiyi bul.
        Ornek: '2 denied attempts' -> 2
        """
        pattern = (
            r"\b(\d+)\s+"
            r"(?:(?:denied|failed|rejected)\s+)?"
            r"(?:" + words + r")\b"
        )

        match = re.search(
            pattern,
            question,
            flags=re.IGNORECASE,
        )

        if match:
            return int(match.group(1))

        return None

    @staticmethod
    def _validate_args(function_name, args, question):
        """Varsayilanlari ve parametre sinirlarini kontrol et."""

        # Tekrarlanan reddedilme esigi
        if function_name == "suspicious_access_patterns":
            explicit_threshold = GeminiRouter._explicit_number(
                question,
                r"attempts?|denials?|tries|failures?|"
                r"denemeler?|denemesi|reddedilme",
            )

            if explicit_threshold is None:
                args["threshold"] = 3
            else:
                args["threshold"] = explicit_threshold

            if not 2 <= args["threshold"] <= 1000:
                return None

            window = args.get("window_minutes", 10)

            if not 1 <= window <= 1440:
                return None

        # Mesai saatleri
        if function_name == "after_hours_access":
            # Kullanicinin acikca belirttigi saatleri yakala.
            match = re.search(
                r"\b(\d{1,2}):00\s*(?:to|-|–)\s*"
                r"(\d{1,2}):00\b",
                question,
                flags=re.IGNORECASE,
            )

            if match:
                args["start_hour"] = int(match.group(1))
                args["end_hour"] = int(match.group(2))
            else:
                args["start_hour"] = 9
                args["end_hour"] = 18

            start = args["start_hour"]
            end = args["end_hour"]

            if not 0 <= start < end <= 24:
                return None

        return args

    def route(
        self,
        question: str,
        functions: list[Function],
    ) -> tuple[str, dict] | None:

        if not functions:
            return None

        # Sadece yetkili fonksiyonlari Gemini'ye sun.
        declarations = []

        for fn in functions:
            properties = {}

            for param_name, param_type in fn.params.items():
                if param_type is int:
                    param_schema = types.Schema(type="INTEGER")
                elif param_type is str:
                    param_schema = types.Schema(type="STRING")
                else:
                    continue

                properties[param_name] = param_schema

            declarations.append(
                types.FunctionDeclaration(
                    name=fn.name,
                    description=fn.description,
                    parameters=types.Schema(
                        type="OBJECT",
                        properties=properties,
                    ),
                )
            )

        response = None

        # Gecici API hatalarinda en fazla 3 deneme.
        for attempt in range(3):
            try:
                response = self.client.models.generate_content(
                    model=self.model,
                    contents=question,
                    config=types.GenerateContentConfig(
                        system_instruction=(
                            "You are a function router for a BLE access "
                            "analytics system. Select exactly one available "
                            "function when the question can be answered by it. "
                            "Never invent function names or arguments. "
                            "Do not answer using fabricated data. "
                            "Use default parameter values when the user "
                            "does not specify them. "
                            "For suspicious_access_patterns, the default "
                            "threshold is 3 and window_minutes is 10. "
                            "For after_hours_access, working hours are "
                            "09:00 to 18:00 Europe/Istanbul local time by default. "
                            "Always ensure start_hour is less than end_hour."
                        ),
                        tools=[
                            types.Tool(
                                function_declarations=declarations
                            )
                        ],
                        temperature=0,
                    ),
                )
                break

            except Exception as e:
                # Task 15: API hatasi ASLA "Gemini reddetti" (None) gibi
                # gorunmemeli. None sadece Gemini gercekten gecerli bir
                # fonksiyon secmediginde donmeli. Aksi halde timeout olan
                # bir guvenlik testi yanlislikla PASS sayilir.
                status = getattr(e, "code", None)
                transient = status in (429, 500, 502, 503, 504) or status is None

                if not transient:
                    # 400/401/403/404 gibi kalici hatalar (yanlis API key,
                    # yanlis model adi). Tekrar denemek ise yaramaz.
                    raise GeminiUnavailableError(
                        f"Gemini API error ({status}): "
                        f"{type(e).__name__}: {e}"
                    ) from e

                if attempt == 2:
                    raise GeminiUnavailableError(
                        f"Gemini API unavailable after 3 attempts: "
                        f"{type(e).__name__}: {e}"
                    ) from e

                delay = min(
                    2 ** attempt + random.uniform(0, 1),
                    5,
                )

                print(
                    f"Temporary Gemini error "
                    f"({status or type(e).__name__}). "
                    f"Retrying in {delay:.1f}s..."
                )
                time.sleep(delay)

        if response is None or not response.candidates:
            return None

        calls = response.function_calls or []

        if len(calls) != 1:
            return None

        call = calls[0]

        # Gemini sadece izin verilen fonksiyonlari secebilir.
        allowed_functions = {
            fn.name: fn for fn in functions
        }

        if call.name not in allowed_functions:
            return None

        selected_function = allowed_functions[call.name]
        args = dict(call.args or {})

        # Bilinmeyen veya yanlis tipte parametreleri reddet.
        for param_name, value in args.items():
            expected_type = selected_function.params.get(param_name)

            if expected_type is None:
                return None

            if expected_type is int:
                if type(value) is not int:
                    return None

            elif expected_type is str:
                if not isinstance(value, str):
                    return None

        args = self._validate_args(
            call.name,
            args,
            question,
        )

        if args is None:
            return None

        return call.name, args
