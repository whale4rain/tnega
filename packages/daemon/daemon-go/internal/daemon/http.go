package daemon

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"time"
	"unicode/utf8"
)

// The HTTP the runtime's web tools make from this machine, as
// `@tnega/process-local` (network.ts) does: public destinations only, unless
// the host is trusted or the call allows private ones; redirects followed by
// hand so each hop is checked; the proxy from the environment.

var defaultAllowedHosts = []string{
	"github.com", "*.github.com", "*.githubusercontent.com",
	"gitlab.com", "registry.npmjs.org", "registry.npmmirror.com", "pypi.org", "files.pythonhosted.org",
}

func isAllowedHost(host string) bool {
	name := strings.TrimSuffix(strings.ToLower(host), ".")
	for _, entry := range defaultAllowedHosts {
		if strings.HasPrefix(entry, "*.") {
			domain := entry[2:]
			if name == domain || strings.HasSuffix(name, "."+domain) {
				return true
			}
		} else if name == entry {
			return true
		}
	}
	return false
}

func isFakeIPAddress(address string) bool {
	ip := net.ParseIP(address).To4()
	return ip != nil && ip[0] == 198 && (ip[1] == 18 || ip[1] == 19)
}

// isPublicAddress follows network.ts's list of private and reserved ranges.
func isPublicAddress(address string) bool {
	if strings.Contains(address, ":") {
		value := strings.ToLower(address)
		for _, prefix := range []string{"::ffff:", "2002:", "64:ff9b:", "fc", "fd", "fe8", "fe9", "fea", "feb", "ff", "2001:db8:"} {
			if strings.HasPrefix(value, prefix) {
				return false
			}
		}
		return value != "::1" && value != "::"
	}
	ip := net.ParseIP(address).To4()
	if ip == nil {
		return false
	}
	a, b := ip[0], ip[1]
	return a != 0 && a != 10 && a != 127 && a < 224 &&
		!(a == 169 && b == 254) && !(a == 192 && (b == 168 || b == 0)) &&
		!(a == 100 && b >= 64 && b <= 127) &&
		!(a == 172 && b >= 16 && b <= 31) && !(a == 198 && (b == 18 || b == 19))
}

func assertPublicHTTPURL(ctx context.Context, target *url.URL) error {
	if target.Scheme != "https" && target.Scheme != "http" {
		return fmt.Errorf("unsupported protocol: %s:", target.Scheme)
	}
	if target.User != nil {
		return errors.New("URL credentials are not allowed")
	}
	host := strings.ToLower(strings.Trim(target.Hostname(), "[]"))
	if host == "" || host == "localhost" || strings.HasSuffix(host, ".localhost") || strings.HasSuffix(host, ".local") {
		name := host
		if name == "" {
			name = target.String()
		}
		return fmt.Errorf("HTTP destination must be public: %s is a local name", name)
	}
	literal := net.ParseIP(host) != nil
	if !literal && isAllowedHost(host) {
		return nil
	}
	addresses := []string{host}
	if !literal {
		found, err := net.DefaultResolver.LookupHost(ctx, host)
		if err != nil {
			return fmt.Errorf("DNS lookup for %s failed (ENOTFOUND). Check the network connection, DNS or proxy settings.", host)
		}
		addresses = found
	}
	blocked := ""
	for _, address := range addresses {
		if !isPublicAddress(address) {
			blocked = address
			break
		}
	}
	if blocked != "" && isFakeIPAddress(blocked) {
		return nil
	}
	if len(addresses) == 0 || blocked != "" {
		if blocked == "" {
			blocked = "no address"
		}
		return fmt.Errorf("HTTP destination must be public: %s resolves to %s, a private or reserved address. If you trust %s, add it to Allowed hosts in Settings → Tools & shell → Network.", host, blocked, host)
	}
	return nil
}

// HTTPFetchParams is `HttpFetchParams`.
type HTTPFetchParams struct {
	URL          string            `json:"url"`
	Headers      map[string]string `json:"headers"`
	MaxBytes     *int              `json:"maxBytes"`
	AllowPrivate bool              `json:"allowPrivate"`
}

// HTTPFetchResult is the `http/fetch` result.
type HTTPFetchResult struct {
	Status    int               `json:"status"`
	OK        bool              `json:"ok"`
	Headers   map[string]string `json:"headers"`
	Body      string            `json:"body"`
	Truncated bool              `json:"truncated"`
}

var httpClient = &http.Client{
	Transport: &http.Transport{Proxy: http.ProxyFromEnvironment, TLSHandshakeTimeout: 15 * time.Second},
	CheckRedirect: func(*http.Request, []*http.Request) error {
		return http.ErrUseLastResponse
	},
}

func fetchHTTP(ctx context.Context, params HTTPFetchParams) (*HTTPFetchResult, error) {
	target, err := url.Parse(params.URL)
	if err != nil || target.Scheme == "" {
		return nil, fmt.Errorf("Invalid URL: %s", params.URL)
	}
	var response *http.Response
	for redirects := 0; redirects <= 5; redirects++ {
		if !params.AllowPrivate {
			if err := assertPublicHTTPURL(ctx, target); err != nil {
				return nil, err
			}
		}
		request, err := http.NewRequestWithContext(ctx, http.MethodGet, target.String(), nil)
		if err != nil {
			return nil, err
		}
		for key, value := range params.Headers {
			request.Header.Set(key, value)
		}
		response, err = httpClient.Do(request)
		if err != nil {
			if ctx.Err() != nil {
				return nil, ctx.Err()
			}
			return nil, fmt.Errorf("could not reach %s: %v", target.Host, err)
		}
		switch response.StatusCode {
		case 301, 302, 303, 307, 308:
		default:
			redirects = 6
			continue
		}
		location := response.Header.Get("Location")
		response.Body.Close()
		if location == "" || redirects == 5 {
			return nil, errors.New("HTTP redirect limit reached")
		}
		next, err := target.Parse(location)
		if err != nil {
			return nil, err
		}
		target = next
	}
	if response == nil {
		return nil, errors.New("HTTP request produced no response")
	}
	defer response.Body.Close()
	maxBytes := 256 * 1024
	if params.MaxBytes != nil {
		maxBytes = *params.MaxBytes
	}
	body, err := io.ReadAll(io.LimitReader(response.Body, int64(maxBytes)+1))
	if err != nil {
		return nil, err
	}
	truncated := len(body) > maxBytes
	if truncated {
		body = body[:maxBytes]
	}
	headers := map[string]string{}
	for key, values := range response.Header {
		headers[strings.ToLower(key)] = strings.Join(values, ", ")
	}
	text := string(body)
	if !utf8.ValidString(text) {
		text = strings.ToValidUTF8(text, "�")
	}
	return &HTTPFetchResult{
		Status:    response.StatusCode,
		OK:        response.StatusCode >= 200 && response.StatusCode < 300,
		Headers:   headers,
		Body:      text,
		Truncated: truncated,
	}, nil
}
