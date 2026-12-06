package handlers

import (
	"context"
	"fmt"
	"os/exec"
	"strings"
	"time"
)

func (h *Handlers) checkPrivateGitTree(cwd string) error {
	if !h.guard.hasPrivateRoots() {
		return nil
	}
	if len(h.guard.privateRootsWithin(cwd)) > 0 {
		return errExecutorPrivatePath
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	probe := exec.CommandContext(ctx, "git", "rev-parse", "--show-toplevel")
	probe.Dir = cwd
	out, _, code, truncated := runCapped(probe, 32768)
	if err := ctx.Err(); err != nil {
		return err
	}
	if truncated {
		return errExecutorPrivatePath
	}
	if code != 0 {
		return nil
	} // no repository; no-index operands are checked separately
	root, err := h.guard.CheckExisting(strings.TrimSpace(string(out)))
	if err != nil {
		return err
	}
	if len(h.guard.privateRootsWithin(root)) > 0 {
		return errExecutorPrivatePath
	}
	return nil
}

// GitStatus runs bounded status through the same helper policy as workspace Git.
func (h *Handlers) GitStatus(params map[string]any) (any, error) {
	cwd, err := h.guardedExistingPath(params, "cwd")
	if err != nil {
		return nil, err
	}
	if err := h.checkPrivateGitTree(cwd); err != nil {
		return nil, err
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	g := &workspaceGit{ctx: ctx, root: cwd, remaining: 32768, env: gitWorkspaceEnv(nil)}
	if err := h.checkGitHelpers(g, false); err != nil {
		return nil, err
	}
	g.remaining, g.truncated = h.maxRpcBytes, false
	stdout, _, err := g.run("status", "--porcelain")
	if err != nil {
		return nil, err
	}
	return map[string]any{"stdout": stdout}, nil
}

// GitDiff keeps the legacy result shape but cannot bypass disable-shell via Git helpers.
func (h *Handlers) GitDiff(params map[string]any) (any, error) {
	cwd, err := h.guardedExistingPath(params, "cwd")
	if err != nil {
		return nil, err
	}
	maxBytes := intParam(params, "maxBytes", 2*1024*1024)
	if maxBytes <= 0 {
		maxBytes = 2 * 1024 * 1024
	}
	if maxBytes > h.maxRpcBytes {
		maxBytes = h.maxRpcBytes
	}
	gitArgs := []string{"diff", "--no-ext-diff", "--no-textconv"}
	pathsOnly := false
	if raw, ok := params["args"].([]any); ok {
		for _, a := range raw {
			if s, ok := a.(string); ok {
				if !pathsOnly && (s == "--ext-diff" || s == "--textconv" || strings.HasPrefix(s, "--ext-diff=") || strings.HasPrefix(s, "--textconv=")) {
					return nil, fmt.Errorf("external Git diff helpers are not supported by this read RPC")
				}
				if s == "--" {
					pathsOnly = true
				}
				if err := h.guard.checkPrivateArgument(cwd, s); err != nil {
					return nil, err
				}
				gitArgs = append(gitArgs, s)
			}
		}
	}
	if err := h.checkPrivateGitTree(cwd); err != nil {
		return nil, err
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	g := &workspaceGit{ctx: ctx, root: cwd, remaining: 32768, env: gitWorkspaceEnv(nil)}
	if err := h.checkGitHelpers(g, false); err != nil {
		return nil, err
	}
	g.remaining, g.truncated = maxBytes, false
	stdout, code, err := g.run(gitArgs...)
	// `--exit-code` and `--no-index` use 1 for an ordinary difference.
	if err != nil && (code != 1 || ctx.Err() != nil) {
		return nil, err
	}
	return map[string]any{"stdout": stdout, "truncated": g.truncated}, nil
}
