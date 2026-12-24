//go:build !unix

package main

func matchOwner(string) error { return nil }
