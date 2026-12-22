package protocol

import (
	"errors"
	"fmt"
	"net/url"
	"strings"

	"github.com/ChrisXHLeung/ScaleTag/cli/internal/crypto"
)

const (
	// DefaultHost is the primary official ScaleTag hostname.
	DefaultHost = "scaletag.top"
	// AlternateHost is the secondary official ScaleTag hostname.
	AlternateHost = "www.scaletag.top"
	// DefaultOrigin is the primary official ScaleTag HTTPS origin.
	DefaultOrigin = "https://scaletag.top"
)

var (
	// ErrInvalidOrigin indicates a host or origin outside the official ScaleTag HTTPS allowlist.
	ErrInvalidOrigin = errors.New("invalid ScaleTag origin")
	// ErrInvalidEndpoint indicates a disallowed or malformed Secrex API endpoint URL.
	ErrInvalidEndpoint = errors.New("invalid Secrex endpoint URL")
	// ErrInvalidShareLink indicates a malformed or disallowed Secrex share link.
	ErrInvalidShareLink = errors.New("invalid Secrex share link")
)

// ShareLink is a parsed and validated Secrex share URL.
// CanonicalURL never contains a fragment or query string.
// FragmentPassword is populated only if the input share link carried a valid #<password> fragment.
type ShareLink struct {
	Origin           string
	Host             string
	ID               string
	CanonicalURL     string
	FragmentPassword string
}

func isAllowedHost(host string) bool {
	return host == DefaultHost || host == AlternateHost
}

func hasControlOrSpace(s string) bool {
	for i := 0; i < len(s); i++ {
		c := s[i]
		if c <= 0x20 || c == 0x7f {
			return true
		}
	}
	return false
}

// ValidateHost validates an official ScaleTag hostname (case-insensitive) and returns its canonical HTTPS origin.
func ValidateHost(rawHost string) (string, error) {
	host := strings.ToLower(strings.TrimSpace(rawHost))
	if host == "" {
		return "", fmt.Errorf("%w: host is required", ErrInvalidOrigin)
	}
	if !isAllowedHost(host) {
		return "", fmt.Errorf("%w: only %s and %s are allowed", ErrInvalidOrigin, DefaultHost, AlternateHost)
	}
	return "https://" + host, nil
}

// ValidateOrigin strictly validates an official ScaleTag HTTPS origin (port empty or 443, no path/query/fragment/userinfo).
func ValidateOrigin(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || hasControlOrSpace(trimmed) {
		return "", fmt.Errorf("%w: origin contains invalid characters", ErrInvalidOrigin)
	}
	if strings.ContainsAny(trimmed, "?#\\") {
		return "", fmt.Errorf("%w: query, fragment, or backslash not allowed", ErrInvalidOrigin)
	}

	u, err := url.Parse(trimmed)
	if err != nil {
		return "", fmt.Errorf("%w: malformed URL", ErrInvalidOrigin)
	}
	if !strings.EqualFold(u.Scheme, "https") {
		return "", fmt.Errorf("%w: only https scheme is allowed", ErrInvalidOrigin)
	}
	if u.User != nil || u.Opaque != "" {
		return "", fmt.Errorf("%w: userinfo or opaque URL not allowed", ErrInvalidOrigin)
	}
	if u.RawQuery != "" || u.ForceQuery || u.Fragment != "" || u.RawFragment != "" {
		return "", fmt.Errorf("%w: query or fragment not allowed", ErrInvalidOrigin)
	}
	if u.Path != "" || u.RawPath != "" {
		return "", fmt.Errorf("%w: origin must not include a path", ErrInvalidOrigin)
	}

	port := u.Port()
	if port != "" && port != "443" {
		return "", fmt.Errorf("%w: only HTTPS port 443 is allowed", ErrInvalidOrigin)
	}

	host := strings.ToLower(u.Hostname())
	if !isAllowedHost(host) {
		return "", fmt.Errorf("%w: only %s and %s are allowed", ErrInvalidOrigin, DefaultHost, AlternateHost)
	}
	lowerRawHost := strings.ToLower(u.Host)
	if lowerRawHost != host && lowerRawHost != host+":443" {
		return "", fmt.Errorf("%w: invalid host authority", ErrInvalidOrigin)
	}

	return "https://" + host, nil
}

func isValidAPIPath(path string) bool {
	if path == "/api/secrex/" {
		return true
	}
	if !strings.HasPrefix(path, "/api/secrex/") {
		return false
	}
	rest := strings.TrimPrefix(path, "/api/secrex/")
	parts := strings.Split(rest, "/")
	if len(parts) != 2 {
		return false
	}
	id, action := parts[0], parts[1]
	if !crypto.IsValidID(id) {
		return false
	}
	return action == "claim" || action == "end" || action == "revoke"
}

// ValidateEndpointURL strictly validates a full Secrex API URL against the official host/port/path allowlist.
func ValidateEndpointURL(raw string) (origin string, canonicalURL string, err error) {
	if raw == "" || hasControlOrSpace(raw) {
		return "", "", fmt.Errorf("%w: endpoint contains invalid characters", ErrInvalidEndpoint)
	}
	if strings.ContainsAny(raw, "?#%\\") {
		return "", "", fmt.Errorf("%w: endpoint must not contain query, fragment, percent-encoding, or backslash", ErrInvalidEndpoint)
	}

	u, err := url.Parse(raw)
	if err != nil {
		return "", "", fmt.Errorf("%w: malformed URL", ErrInvalidEndpoint)
	}
	if !strings.EqualFold(u.Scheme, "https") {
		return "", "", fmt.Errorf("%w: only https scheme is allowed", ErrInvalidEndpoint)
	}
	if u.User != nil || u.Opaque != "" {
		return "", "", fmt.Errorf("%w: userinfo or opaque URL not allowed", ErrInvalidEndpoint)
	}
	if u.RawQuery != "" || u.ForceQuery || u.Fragment != "" || u.RawFragment != "" {
		return "", "", fmt.Errorf("%w: query or fragment not allowed", ErrInvalidEndpoint)
	}

	port := u.Port()
	if port != "" && port != "443" {
		return "", "", fmt.Errorf("%w: only HTTPS port 443 is allowed", ErrInvalidEndpoint)
	}

	host := strings.ToLower(u.Hostname())
	if !isAllowedHost(host) {
		return "", "", fmt.Errorf("%w: only %s and %s are allowed", ErrInvalidEndpoint, DefaultHost, AlternateHost)
	}
	lowerRawHost := strings.ToLower(u.Host)
	if lowerRawHost != host && lowerRawHost != host+":443" {
		return "", "", fmt.Errorf("%w: invalid host authority", ErrInvalidEndpoint)
	}

	if u.RawPath != "" || !isValidAPIPath(u.Path) {
		return "", "", fmt.Errorf("%w: disallowed API path", ErrInvalidEndpoint)
	}

	origin = "https://" + host
	return origin, origin + u.Path, nil
}

// BuildEndpointURL validates origin and path and returns the canonical official Secrex API URL.
func BuildEndpointURL(origin, path string) (string, string, error) {
	canonicalOrigin, err := ValidateOrigin(origin)
	if err != nil {
		return "", "", err
	}
	return ValidateEndpointURL(canonicalOrigin + path)
}

// ParseShareLink parses and validates an official ScaleTag Secrex share URL.
// It accepts https://scaletag.top/secrex/<id> or https://www.scaletag.top/secrex/<id>
// (with optional explicit :443 port and optional trailing slash).
// If a #<password> fragment is present, it is validated as a 32-byte base64url password
// and returned separately while stripped from CanonicalURL.
func ParseShareLink(raw string) (ShareLink, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || hasControlOrSpace(trimmed) {
		return ShareLink{}, fmt.Errorf("%w: empty or malformed link", ErrInvalidShareLink)
	}
	if strings.ContainsAny(trimmed, "?\\") {
		return ShareLink{}, fmt.Errorf("%w: query string or backslash not allowed", ErrInvalidShareLink)
	}

	basePart := trimmed
	fragmentPart := ""
	hasFragment := false
	if idx := strings.IndexByte(trimmed, '#'); idx >= 0 {
		hasFragment = true
		basePart = trimmed[:idx]
		fragmentPart = trimmed[idx+1:]
		if fragmentPart == "" || strings.Contains(fragmentPart, "#") || !crypto.IsValidPassword(fragmentPart) {
			return ShareLink{}, fmt.Errorf("%w: invalid password fragment", ErrInvalidShareLink)
		}
	}

	if strings.Contains(basePart, "%") {
		return ShareLink{}, fmt.Errorf("%w: percent-encoding not allowed in share link", ErrInvalidShareLink)
	}

	u, err := url.Parse(basePart)
	if err != nil {
		return ShareLink{}, fmt.Errorf("%w: malformed URL", ErrInvalidShareLink)
	}
	if !strings.EqualFold(u.Scheme, "https") {
		return ShareLink{}, fmt.Errorf("%w: only https scheme is allowed", ErrInvalidShareLink)
	}
	if u.User != nil || u.Opaque != "" || u.RawQuery != "" || u.ForceQuery || u.Fragment != "" || u.RawFragment != "" {
		return ShareLink{}, fmt.Errorf("%w: disallowed URL components", ErrInvalidShareLink)
	}

	port := u.Port()
	if port != "" && port != "443" {
		return ShareLink{}, fmt.Errorf("%w: only HTTPS port 443 is allowed", ErrInvalidShareLink)
	}

	host := strings.ToLower(u.Hostname())
	if !isAllowedHost(host) {
		return ShareLink{}, fmt.Errorf("%w: only %s and %s are allowed", ErrInvalidShareLink, DefaultHost, AlternateHost)
	}
	lowerRawHost := strings.ToLower(u.Host)
	if lowerRawHost != host && lowerRawHost != host+":443" {
		return ShareLink{}, fmt.Errorf("%w: invalid host authority", ErrInvalidShareLink)
	}

	p := strings.TrimSuffix(u.Path, "/")
	if !strings.HasPrefix(p, "/secrex/") {
		return ShareLink{}, fmt.Errorf("%w: path must be /secrex/<id>", ErrInvalidShareLink)
	}
	id := strings.TrimPrefix(p, "/secrex/")
	if !crypto.IsValidID(id) {
		return ShareLink{}, fmt.Errorf("%w: invalid secret id", ErrInvalidShareLink)
	}

	origin := "https://" + host
	link := ShareLink{
		Origin:       origin,
		Host:         host,
		ID:           id,
		CanonicalURL: origin + "/secrex/" + id,
	}
	if hasFragment {
		link.FragmentPassword = fragmentPart
	}
	return link, nil
}
