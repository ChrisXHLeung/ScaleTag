package protocol

import (
	"errors"
	"testing"

	"github.com/ChrisXHLeung/ScaleTag/cli/internal/crypto"
)

func testCanonicalID() string {
	return crypto.EncodeBase64URL([]byte("0123456789abcdef"))
}

func testCanonicalToken32(seed byte) string {
	b := make([]byte, 32)
	for i := range b {
		b[i] = seed + byte(i)
	}
	return crypto.EncodeBase64URL(b)
}

func TestValidateHostAndOriginAllowlist(t *testing.T) {
	validHosts := []struct {
		raw  string
		want string
	}{
		{"scaletag.top", "https://scaletag.top"},
		{"www.scaletag.top", "https://www.scaletag.top"},
		{"  SCALETAG.TOP  ", "https://scaletag.top"},
		{"WWW.SCALETAG.TOP", "https://www.scaletag.top"},
	}
	for _, tc := range validHosts {
		got, err := ValidateHost(tc.raw)
		if err != nil {
			t.Fatalf("ValidateHost(%q) unexpected error: %v", tc.raw, err)
		}
		if got != tc.want {
			t.Fatalf("ValidateHost(%q) = %q, want %q", tc.raw, got, tc.want)
		}
	}

	invalidHosts := []string{
		"",
		"   ",
		"http://scaletag.top",
		"https://scaletag.top",
		"sub.scaletag.top",
		"scaletag.top.evil.test",
		"scaletag.top:443",
		"127.0.0.1",
		"localhost",
	}
	for _, raw := range invalidHosts {
		if _, err := ValidateHost(raw); !errors.Is(err, ErrInvalidOrigin) {
			t.Fatalf("ValidateHost(%q) error = %v, want ErrInvalidOrigin", raw, err)
		}
	}

	validOrigins := []struct {
		raw  string
		want string
	}{
		{"https://scaletag.top", "https://scaletag.top"},
		{"https://www.scaletag.top", "https://www.scaletag.top"},
		{"HTTPS://SCALETAG.TOP:443", "https://scaletag.top"},
		{"https://www.scaletag.top:443", "https://www.scaletag.top"},
	}
	for _, tc := range validOrigins {
		got, err := ValidateOrigin(tc.raw)
		if err != nil {
			t.Fatalf("ValidateOrigin(%q) unexpected error: %v", tc.raw, err)
		}
		if got != tc.want {
			t.Fatalf("ValidateOrigin(%q) = %q, want %q", tc.raw, got, tc.want)
		}
	}

	invalidOrigins := []string{
		"",
		"http://scaletag.top",
		"http://www.scaletag.top",
		"https://scaletag.top:8443",
		"https://scaletag.top:80",
		"https://sub.scaletag.top",
		"https://scaletag.top.example.test",
		"https://127.0.0.1:443",
		"https://[::1]:443",
		"https://user:pass@scaletag.top",
		"https://scaletag.top/",
		"https://scaletag.top/secrex",
		"https://scaletag.top?a=1",
		"https://scaletag.top#frag",
		"https://scaletag.top\\evil",
		"https://scaletag.top\n",
	}
	for _, raw := range invalidOrigins {
		if _, err := ValidateOrigin(raw); !errors.Is(err, ErrInvalidOrigin) {
			t.Fatalf("ValidateOrigin(%q) error = %v, want ErrInvalidOrigin", raw, err)
		}
	}
	t.Logf("verified strict official host/origin allowlist (%d valid, %d rejected)", len(validHosts)+len(validOrigins), len(invalidHosts)+len(invalidOrigins))
}

func TestValidateEndpointURLStrictAllowlist(t *testing.T) {
	id := testCanonicalID()
	valid := []struct {
		url        string
		wantOrigin string
		wantCanon  string
	}{
		{"https://scaletag.top/api/secrex/", "https://scaletag.top", "https://scaletag.top/api/secrex/"},
		{"https://www.scaletag.top:443/api/secrex/", "https://www.scaletag.top", "https://www.scaletag.top/api/secrex/"},
		{"https://scaletag.top/api/secrex/" + id + "/claim", "https://scaletag.top", "https://scaletag.top/api/secrex/" + id + "/claim"},
		{"https://scaletag.top/api/secrex/" + id + "/end", "https://scaletag.top", "https://scaletag.top/api/secrex/" + id + "/end"},
		{"https://www.scaletag.top/api/secrex/" + id + "/revoke", "https://www.scaletag.top", "https://www.scaletag.top/api/secrex/" + id + "/revoke"},
	}
	for _, tc := range valid {
		origin, canon, err := ValidateEndpointURL(tc.url)
		if err != nil {
			t.Fatalf("ValidateEndpointURL(%q) unexpected error: %v", tc.url, err)
		}
		if origin != tc.wantOrigin || canon != tc.wantCanon {
			t.Fatalf("ValidateEndpointURL(%q) = (%q, %q), want (%q, %q)", tc.url, origin, canon, tc.wantOrigin, tc.wantCanon)
		}
	}

	invalid := []string{
		"",
		"http://scaletag.top/api/secrex/",
		"https://scaletag.top:8443/api/secrex/",
		"https://evil.example.test/api/secrex/",
		"https://scaletag.top/api/polls",
		"https://scaletag.top/api/secrex",
		"https://scaletag.top/api/secrex/not-a-valid-id/claim",
		"https://scaletag.top/api/secrex/" + id + "/delete",
		"https://scaletag.top/api/secrex/" + id + "/claim?x=1",
		"https://scaletag.top/api/secrex/" + id + "/claim#frag",
		"https://scaletag.top/api/secrex/%2e%2e/claim",
		"https://user@scaletag.top/api/secrex/",
	}
	for _, raw := range invalid {
		if _, _, err := ValidateEndpointURL(raw); !errors.Is(err, ErrInvalidEndpoint) {
			t.Fatalf("ValidateEndpointURL(%q) error = %v, want ErrInvalidEndpoint", raw, err)
		}
	}
	t.Logf("verified strict Secrex API endpoint allowlist (%d valid, %d rejected)", len(valid), len(invalid))
}

func TestParseShareLinkAndFragmentIsolation(t *testing.T) {
	id := testCanonicalID()
	pw := testCanonicalToken32(0x10)

	link, err := ParseShareLink("https://www.scaletag.top:443/secrex/" + id + "/#" + pw + "\n")
	if err != nil {
		t.Fatalf("ParseShareLink valid with fragment failed: %v", err)
	}
	if link.Origin != "https://www.scaletag.top" || link.Host != AlternateHost || link.ID != id {
		t.Fatalf("unexpected parsed link fields: %+v", link)
	}
	if link.CanonicalURL != "https://www.scaletag.top/secrex/"+id {
		t.Fatalf("CanonicalURL = %q, want fragment stripped", link.CanonicalURL)
	}
	if link.FragmentPassword != pw {
		t.Fatalf("FragmentPassword mismatch")
	}

	linkNoFrag, err := ParseShareLink("https://scaletag.top/secrex/" + id)
	if err != nil {
		t.Fatalf("ParseShareLink valid without fragment failed: %v", err)
	}
	if linkNoFrag.FragmentPassword != "" {
		t.Fatalf("expected empty FragmentPassword, got non-empty")
	}

	invalidLinks := []string{
		"",
		"http://scaletag.top/secrex/" + id,
		"https://scaletag.top:8443/secrex/" + id,
		"https://evil.example.test/secrex/" + id,
		"https://scaletag.top/secrex/short",
		"https://scaletag.top/vote/" + id,
		"https://scaletag.top/secrex/" + id + "?a=1",
		"https://scaletag.top/secrex/" + id + "#not-a-valid-32b-password",
		"https://scaletag.top/secrex/" + id + "#" + pw + "#extra",
		"https://scaletag.top/secrex/%2e%2e",
	}
	for _, raw := range invalidLinks {
		if _, err := ParseShareLink(raw); !errors.Is(err, ErrInvalidShareLink) {
			t.Fatalf("ParseShareLink(%q) error = %v, want ErrInvalidShareLink", raw, err)
		}
	}
	t.Logf("verified share link parsing and #fragment isolation (%d rejected)", len(invalidLinks))
}

func TestParseLifetimeAndCredentialInputs(t *testing.T) {
	lifetimes := map[string]int{
		"":      Lifetime7Days,
		"15m":   Lifetime15Minutes,
		"15":    Lifetime15Minutes,
		"1h":    Lifetime1Hour,
		"60m":   Lifetime1Hour,
		"60":    Lifetime1Hour,
		"1d":    Lifetime1Day,
		"24h":   Lifetime1Day,
		"1440":  Lifetime1Day,
		"7d":    Lifetime7Days,
		"10080": Lifetime7Days,
	}
	for raw, want := range lifetimes {
		got, err := ParseLifetimeMinutes(raw)
		if err != nil || got != want {
			t.Fatalf("ParseLifetimeMinutes(%q) = (%d, %v), want (%d, nil)", raw, got, err, want)
		}
	}
	for _, bad := range []string{"0", "14", "5m", "30d", "10081", "-15", "abc"} {
		if _, err := ParseLifetimeMinutes(bad); !errors.Is(err, ErrInvalidLifetime) {
			t.Fatalf("ParseLifetimeMinutes(%q) error = %v, want ErrInvalidLifetime", bad, err)
		}
	}

	id := testCanonicalID()
	sec := testCanonicalToken32(0x30)
	sess := testCanonicalToken32(0x50)

	orig, pid, psec, fromJSON, err := ParseRevokeInput([]byte(id+"."+sec+"\n"), DefaultOrigin)
	if err != nil || fromJSON || orig != DefaultOrigin || pid != id || psec != sec {
		t.Fatalf("ParseRevokeInput plain failed: (%q, %q, %v, %v)", orig, pid, fromJSON, err)
	}
	jsonRevoke := []byte(`{"origin":"https://www.scaletag.top","id":"` + id + `","revokeCode":"` + id + `.` + sec + `"}`)
	orig, pid, psec, fromJSON, err = ParseRevokeInput(jsonRevoke, DefaultOrigin)
	if err != nil || !fromJSON || orig != "https://www.scaletag.top" || pid != id || psec != sec {
		t.Fatalf("ParseRevokeInput JSON failed: (%q, %q, %v, %v)", orig, pid, fromJSON, err)
	}
	badJSONRevoke := []byte(`{"origin":"https://scaletag.top","id":"` + crypto.EncodeBase64URL([]byte("fedcba9876543210")) + `","revokeCode":"` + id + `.` + sec + `"}`)
	if _, _, _, _, err := ParseRevokeInput(badJSONRevoke, DefaultOrigin); !errors.Is(err, ErrInvalidRevokeCode) {
		t.Fatalf("ParseRevokeInput mismatched id error = %v, want ErrInvalidRevokeCode", err)
	}

	rec, fromJSON, err := ParseSessionInput([]byte(sess + "\n"))
	if err != nil || fromJSON || rec.Session != sess {
		t.Fatalf("ParseSessionInput raw failed: (%+v, %v, %v)", rec, fromJSON, err)
	}
	jsonSess := []byte(`{"origin":"https://scaletag.top","id":"` + id + `","session":"` + sess + `","expiresAt":1700000000000}`)
	rec, fromJSON, err = ParseSessionInput(jsonSess)
	if err != nil || !fromJSON || rec.Origin != DefaultOrigin || rec.ID != id || rec.Session != sess {
		t.Fatalf("ParseSessionInput JSON failed: (%+v, %v, %v)", rec, fromJSON, err)
	}
	if _, _, err := ParseSessionInput([]byte("not-a-valid-token")); !errors.Is(err, ErrInvalidSessionRecord) {
		t.Fatalf("ParseSessionInput invalid token error = %v, want ErrInvalidSessionRecord", err)
	}
	t.Logf("verified lifetime enum, revoke code/JSON, and session token/JSON parsing")
}
