import sys, unittest
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from process_cover import nb_fetch_routes, nb_diag_line

URL = "https://www.naughtyblog.st/ass-masterpiece-lucky-kay/"
REAL = "Title: Ass Masterpiece - Lucky Kay\nSite: AssMasterpiece\nCast: Lucky Kay\nReleased: December 15, 2026\n"
CHALLENGE = "Title: Just a moment...\n\nChecking your browser before accessing.\n"

class NbRoutes(unittest.TestCase):
    def test_jina_200_zero_markers_then_variant_success(self):
        # Carter's exact failure shape: direct 403s, jina 200/0 markers.
        # The no-cache jina variant then returns the real page.
        calls = []
        def get(u, headers, timeout):
            calls.append(u)
            if "r.jina.ai" in u:
                if headers.get("x-no-cache"):
                    return 200, REAL, u
                return 200, CHALLENGE, u
            return 403, "<title>Just a moment...</title>", u
        text, final, diag = nb_fetch_routes(URL, get)
        self.assertIn("Site:", text)
        self.assertTrue(any("Just a moment" in d for d in diag), diag)
        self.assertTrue(any("حجم" in d for d in diag), diag)

    def test_direct_me_first_success_stops(self):
        calls = []
        def get(u, headers, timeout):
            calls.append(u)
            return 200, REAL, u
        text, final, diag = nb_fetch_routes(URL, get)
        self.assertEqual(len(calls), 1)
        self.assertIn("naughtyblog.me", calls[0])

    def test_all_fail_diag_precise_and_retry_round(self):
        def get(u, headers, timeout):
            if "r.jina.ai" in u:
                return 200, CHALLENGE, u
            return 403, "<title>Just a moment...</title>" + "x" * 5000, u
        text, final, diag = nb_fetch_routes(URL, get)
        self.assertEqual(text, "")
        self.assertTrue(any("تلاش دوم" in d for d in diag), diag)
        self.assertTrue(all(d.startswith("رانر") for d in diag), diag)

    def test_jina_429_stops_jina(self):
        calls = []
        def get(u, headers, timeout):
            calls.append(u)
            if "r.jina.ai" in u:
                return 429, "RateLimitTriggeredError", u
            return 403, "", u
        nb_fetch_routes(URL, get)
        self.assertEqual(sum("r.jina.ai" in c for c in calls), 1)

    def test_diag_line_counts(self):
        line = nb_diag_line("r.jina.ai", 200, CHALLENGE)
        self.assertIn("نشانگر 0", line)
        self.assertIn("Just a moment", line)

if __name__ == "__main__":
    unittest.main()

class NbSpeed(unittest.TestCase):
    def test_me_first_and_short_timeouts(self):
        calls = []
        def get(u, headers, timeout):
            calls.append((u, timeout))
            if "r.jina.ai" in u:
                return 200, CHALLENGE, u
            return 403, "<title>Just a moment...</title>", u
        nb_fetch_routes(URL, get)
        self.assertIn("naughtyblog.me", calls[0][0])  # fast path first
        for u, timeout in calls:
            self.assertLessEqual(timeout, 30 if "r.jina.ai" in u else 12, u)
